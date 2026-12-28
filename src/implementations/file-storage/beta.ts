import {
  type FileMetadata,
  FileNotFoundError,
  isStagedKey,
  type PresignedReadResponse,
  type PresignedUploadResponse,
  type PromoteFileResponse,
  type ReadFileResponse,
  stripStagingPrefix,
  type UploadConstraints,
  type UploadRequest,
  UploadValidationError,
  type WriteFileResponse,
} from "@antelopejs/interface-file-storage";
import { isRestError } from "@azure/storage-blob";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import { getStorage, type Storage } from "../../storages";
import { blobOf, generateResourceKey, isNotFound, visibilityOf } from "./blobs";
import { fromBlobMetadata, toBlobMetadata, uploadOrigin } from "./metadata";
import {
  copyBlob,
  CreateOnly,
  deleteBlob,
  promote,
  propertiesOf,
  publish,
} from "./publication";
import { streamWithinLimit, transferLimit, withinLimit } from "./time-limits";

const DefaultMimetype = "application/octet-stream";
const MetadataHeaderPrefix = "x-ms-meta-";
const PrintableAscii = /^[ -~]*$/;
const TrailingSlash = /\/$/;

function validateUploadRequest(
  request: UploadRequest,
  constraints?: UploadConstraints,
): void {
  if (!PrintableAscii.test(request.mimetype))
    throw new UploadValidationError(
      `MIME type ${JSON.stringify(request.mimetype)} is not a header value`,
      "MIMETYPE_NOT_ALLOWED",
    );
  const maxSize = constraints?.maxSize;
  if (maxSize !== undefined && request.size > maxSize)
    throw new UploadValidationError(
      `File size ${request.size} exceeds maximum allowed size ${maxSize}`,
      "SIZE_EXCEEDED",
    );
  const allowed = constraints?.allowedMimetypes ?? [];
  if (allowed.length > 0 && !allowed.includes(request.mimetype))
    throw new UploadValidationError(
      `MIME type '${request.mimetype}' is not allowed. Allowed types: ${allowed.join(", ")}`,
      "MIMETYPE_NOT_ALLOWED",
    );
}

function requestMetadata(request: UploadRequest, origin: string) {
  return toBlobMetadata(
    { filename: request.filename, ...request.metadata },
    origin,
  );
}

/**
 * Lists the headers of an upload, all of them signed. `x-ms-blob-content-type`
 * repeats the MIME type because Azure stores it over `Content-Type`.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob
 */
function uploadHeaders(request: UploadRequest) {
  const metadata = requestMetadata(request, uploadOrigin(request.size));
  return {
    "Content-Type": request.mimetype,
    "Content-Length": String(request.size),
    "If-None-Match": CreateOnly.ifNoneMatch,
    "x-ms-blob-type": "BlockBlob",
    "x-ms-blob-content-type": request.mimetype,
    ...Object.fromEntries(
      Object.entries(metadata).map(([name, value]) => [
        `${MetadataHeaderPrefix}${name}`,
        value,
      ]),
    ),
  };
}

function publicReadUrl(
  resourceKey: string,
  storage: Storage,
): string | undefined {
  const { publicUrl } = storage.config;
  if (!publicUrl || visibilityOf(resourceKey, storage) !== "public")
    return undefined;
  const path = resourceKey.split("/").map(encodeURIComponent).join("/");
  return `${publicUrl.replace(TrailingSlash, "")}/${path}`;
}

export namespace internal {
  export const createUploadUrl = async (
    request: UploadRequest,
    constraints?: UploadConstraints,
    storageName?: string,
  ): Promise<PresignedUploadResponse> => {
    validateUploadRequest(request, constraints);
    const storage = getStorage(storageName);
    const resourceKey = generateResourceKey(request);
    const blob = await blobOf(resourceKey, storage);
    const { url, headers, expiresAt } = await withinLimit(
      storage.requestLimit,
      () =>
        storage.signer.signUpload(
          blob,
          uploadHeaders(request),
          storage.config.defaultUploadExpiration,
        ),
    );
    return { uploadUrl: url, resourceKey, expiresAt, headers };
  };

  export const writeFile = async (
    request: UploadRequest,
    body: Uint8Array,
    constraints?: UploadConstraints,
    storageName?: string,
  ): Promise<WriteFileResponse> => {
    validateUploadRequest(request, constraints);
    if (body.byteLength !== request.size)
      throw new UploadValidationError(
        `Body size ${body.byteLength} differs from the declared size ${request.size}`,
        "SIZE_EXCEEDED",
      );
    const storage = getStorage(storageName);
    const resourceKey = generateResourceKey(request);
    const blob = await blobOf(resourceKey, storage);
    const origin = `write-${randomUUID()}`;
    await publish(blob, storage, origin, async () => {
      await withinLimit(
        transferLimit(storage.requestLimit, body.byteLength),
        (abortSignal) =>
          blob.upload(body, body.byteLength, {
            abortSignal,
            conditions: CreateOnly,
            blobHTTPHeaders: { blobContentType: request.mimetype },
            metadata: requestMetadata(request, origin),
          }),
      );
    });
    return { resourceKey };
  };

  export const createReadUrl = async (
    resourceKey: string,
    expiresIn?: number,
    storageName?: string,
  ): Promise<PresignedReadResponse> => {
    const storage = getStorage(storageName);
    const publicUrl = publicReadUrl(resourceKey, storage);
    if (publicUrl !== undefined) return { url: publicUrl };
    const lifetime = expiresIn ?? storage.config.defaultReadExpiration;
    if (lifetime > storage.signer.maxReadExpiration)
      throw new Error(
        `A read URL can last at most ${storage.signer.maxReadExpiration} seconds with Microsoft Entra ID`,
      );
    const blob = await blobOf(resourceKey, storage);
    const { url, expiresAt } = await withinLimit(storage.requestLimit, () =>
      storage.signer.signRead(blob, lifetime),
    );
    return { url, expiresAt };
  };

  export const readFile = async (
    resourceKey: string,
    storageName?: string,
  ): Promise<ReadFileResponse> => {
    const storage = getStorage(storageName);
    const blob = await blobOf(resourceKey, storage);
    const controller = new AbortController();
    try {
      const response = await withinLimit(
        storage.requestLimit,
        (abortSignal) => blob.download(0, undefined, { abortSignal }),
        controller,
      );
      const source = response.readableStreamBody;
      if (!(source instanceof Readable))
        throw new Error("ReadFile requires a readable body");
      return {
        body: streamWithinLimit(source, storage.requestLimit, controller),
        size: response.contentLength ?? 0,
        mimetype: response.contentType ?? DefaultMimetype,
      };
    } catch (error: unknown) {
      if (isNotFound(error)) throw new FileNotFoundError(resourceKey);
      throw error;
    }
  };

  export const deleteFile = async (
    resourceKey: string,
    storageName?: string,
  ): Promise<void> => {
    const storage = getStorage(storageName);
    await deleteBlob(await blobOf(resourceKey, storage), storage);
  };

  export const fileExists = async (
    resourceKey: string,
    storageName?: string,
  ): Promise<boolean> => {
    const storage = getStorage(storageName);
    const blob = await blobOf(resourceKey, storage);
    return (await propertiesOf(blob, storage)) !== undefined;
  };

  export const getFileMetadata = async (
    resourceKey: string,
    storageName?: string,
  ): Promise<FileMetadata> => {
    const storage = getStorage(storageName);
    const blob = await blobOf(resourceKey, storage);
    const properties = await propertiesOf(blob, storage);
    if (!properties) throw new FileNotFoundError(resourceKey);
    const metadata = fromBlobMetadata(properties.metadata ?? {});
    return {
      resourceKey,
      filename: metadata.filename ?? "",
      size: properties.contentLength ?? 0,
      mimetype: properties.contentType ?? DefaultMimetype,
      lastModified: properties.lastModified?.getTime() ?? Date.now(),
      metadata,
    };
  };

  export const moveFile = async (
    sourceKey: string,
    destKey: string,
    storageName?: string,
  ): Promise<void> => {
    if (sourceKey === destKey) return;
    const storage = getStorage(storageName);
    const source = await blobOf(sourceKey, storage);
    const destination = await blobOf(destKey, storage);
    const properties = await propertiesOf(source, storage);
    if (!properties) return;
    if (source.containerName !== destination.containerName)
      throw new Error("Cannot move a file across visibility boundaries");
    try {
      await copyBlob({ blob: source, properties }, destination, storage, {
        metadata: properties.metadata ?? {},
      });
    } catch (error: unknown) {
      if (isRestError(error) && !(await propertiesOf(source, storage))) return;
      throw error;
    }
    await deleteBlob(source, storage);
  };

  export const promoteFile = async (
    resourceKey: string,
    storageName?: string,
  ): Promise<PromoteFileResponse> => {
    if (!isStagedKey(resourceKey)) return { resourceKey };
    const storage = getStorage(storageName);
    const destinationKey = stripStagingPrefix(resourceKey);
    await promote(
      await blobOf(resourceKey, storage),
      await blobOf(destinationKey, storage),
      storage,
    );
    return { resourceKey: destinationKey };
  };
}
