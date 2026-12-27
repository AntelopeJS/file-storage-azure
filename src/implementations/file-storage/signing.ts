import {
  BlobSASPermissions,
  type BlobSASSignatureValues,
  type BlobServiceClient,
  type BlockBlobClient,
  generateBlobSASQueryParameters,
  SASProtocol,
  type StorageSharedKeyCredential,
  type UserDelegationKey,
} from "@azure/storage-blob";

import { withinLimit } from "./time-limits";

const MillisecondsPerSecond = 1000;
const SharedKeyVersion = "2026-04-06";
const StorageHeaderPrefix = "x-ms-";
const SharedKeyLifetime = 15 * 60;
const DelegationKeyLifetime = 7 * 24 * 60 * 60;
const ClockSkew = 5 * 60;
const SharedKeySignedHeaders = [
  "content-encoding",
  "content-language",
  "content-length",
  "content-md5",
  "content-type",
  "date",
  "if-modified-since",
  "if-match",
  "if-none-match",
  "if-unmodified-since",
  "range",
];

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
  expiresAt: number;
}

export interface BlobSigner {
  /** Longest upload lifetime, in seconds, that this credential can sign. */
  readonly maxUploadExpiration: number;
  /** Longest read lifetime, in seconds, that this credential can sign. */
  readonly maxReadExpiration: number;
  /** Signs a PUT that Azure refuses once a client drops or changes a header. */
  signUpload(
    blob: BlockBlobClient,
    headers: Record<string, string>,
    expiresIn: number,
  ): Promise<SignedRequest>;
  signRead(blob: BlockBlobClient, expiresIn: number): Promise<SignedRequest>;
}

function expiryAfter(expiresIn: number): number {
  const now = Math.floor(Date.now() / MillisecondsPerSecond);
  return (now + expiresIn) * MillisecondsPerSecond;
}

function sasValues(
  blob: BlockBlobClient,
  permissions: string,
  expiresAt: number,
): BlobSASSignatureValues {
  const values: BlobSASSignatureValues = {
    containerName: blob.containerName,
    blobName: blob.name,
    permissions: BlobSASPermissions.parse(permissions),
    expiresOn: new Date(expiresAt),
  };
  if (blob.url.startsWith("https:")) values.protocol = SASProtocol.Https;
  return values;
}

function lowercaseNames(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
}

function sharedKeyStringToSign(
  accountName: string,
  blob: BlockBlobClient,
  headers: Record<string, string>,
): string {
  const values = new Map(Object.entries(lowercaseNames(headers)));
  if (values.get("content-length") === "0") values.delete("content-length");
  const storageHeaders = [...values]
    .filter(([name]) => name.startsWith(StorageHeaderPrefix))
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([name, value]) => `${name}:${value}`);
  return [
    "PUT",
    ...SharedKeySignedHeaders.map((name) => values.get(name) ?? ""),
    ...storageHeaders,
    `/${accountName}${new URL(blob.url).pathname}`,
  ].join("\n");
}

/**
 * Signs uploads with the account key through the `Authorization` header, since
 * a SAS made from an account key signs no request header. Azure refuses such a
 * request 15 minutes after its `x-ms-date`, so a shorter lifetime backdates it.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-shared-key
 */
export function sharedKeySigner(
  credential: StorageSharedKeyCredential,
): BlobSigner {
  return {
    maxUploadExpiration: SharedKeyLifetime,
    maxReadExpiration: Number.MAX_SAFE_INTEGER,
    signUpload(blob, headers, expiresIn) {
      const expiresAt = expiryAfter(expiresIn);
      const issuedAt = expiresAt - SharedKeyLifetime * MillisecondsPerSecond;
      const signed = {
        ...headers,
        "x-ms-date": new Date(issuedAt).toUTCString(),
        "x-ms-version": SharedKeyVersion,
      };
      const signature = credential.computeHMACSHA256(
        sharedKeyStringToSign(credential.accountName, blob, signed),
      );
      return Promise.resolve({
        url: blob.url,
        headers: {
          ...signed,
          Authorization: `SharedKey ${credential.accountName}:${signature}`,
        },
        expiresAt,
      });
    },
    signRead(blob, expiresIn) {
      const expiresAt = expiryAfter(expiresIn);
      const values = sasValues(blob, "r", expiresAt);
      const sas = generateBlobSASQueryParameters(values, credential);
      return Promise.resolve({
        url: `${blob.url}?${sas.toString()}`,
        headers: {},
        expiresAt,
      });
    },
  };
}

type DelegationKeySource = (expiresAt: number) => Promise<UserDelegationKey>;

function requestDelegationKey(
  service: BlobServiceClient,
  requestLimit: number,
): Promise<UserDelegationKey> {
  const now = Date.now();
  return withinLimit(requestLimit, (abortSignal) =>
    service.getUserDelegationKey(
      new Date(now - ClockSkew * MillisecondsPerSecond),
      new Date(
        now + (DelegationKeyLifetime - ClockSkew) * MillisecondsPerSecond,
      ),
      { abortSignal },
    ),
  );
}

function cachedDelegationKeys(
  service: BlobServiceClient,
  requestLimit: number,
): DelegationKeySource {
  let current: Promise<UserDelegationKey> | undefined;
  const renew = (): Promise<UserDelegationKey> => {
    const requested = requestDelegationKey(service, requestLimit);
    current = requested;
    requested.catch(() => {
      if (current === requested) current = undefined;
    });
    return requested;
  };
  return async (expiresAt) => {
    const shared = current ?? renew();
    const key = await shared;
    if (key.signedExpiresOn.getTime() >= expiresAt) return key;
    return current === shared || current === undefined ? renew() : current;
  };
}

/**
 * Signs with a user delegation key, obtained through Microsoft Entra ID. Its SAS
 * lists the upload's headers in `srh`, so Azure checks each one's value.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas
 */
export function userDelegationSigner(
  accountName: string,
  service: BlobServiceClient,
  requestLimit: number,
): BlobSigner {
  const delegationKey = cachedDelegationKeys(service, requestLimit);
  const sign = async (
    blob: BlockBlobClient,
    values: BlobSASSignatureValues,
    headers: Record<string, string>,
    expiresAt: number,
  ): Promise<SignedRequest> => {
    const key = await delegationKey(expiresAt);
    const sas = generateBlobSASQueryParameters(values, key, accountName);
    return { url: `${blob.url}?${sas.toString()}`, headers, expiresAt };
  };
  const maxExpiration = DelegationKeyLifetime - 2 * ClockSkew;
  return {
    maxUploadExpiration: maxExpiration,
    maxReadExpiration: maxExpiration,
    signUpload(blob, headers, expiresIn) {
      const expiresAt = expiryAfter(expiresIn);
      const values = sasValues(blob, "w", expiresAt);
      values.requestHeaders = lowercaseNames(headers);
      return sign(blob, values, headers, expiresAt);
    },
    signRead(blob, expiresIn) {
      const expiresAt = expiryAfter(expiresIn);
      return sign(blob, sasValues(blob, "r", expiresAt), {}, expiresAt);
    },
  };
}
