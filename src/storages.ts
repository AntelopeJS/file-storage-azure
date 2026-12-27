import {
  BlobServiceClient,
  type ContainerClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import type { Visibility } from "@antelopejs/interface-file-storage";

import {
  type BlobSigner,
  sharedKeySigner,
  userDelegationSigner,
} from "./implementations/file-storage/signing";

const DefaultStorageName = "default";
const DefaultRequestTimeout = 30;
const MillisecondsPerSecond = 1000;

export interface StorageConfig {
  accountName: string;
  /**
   * Account key. Without it, the module signs in to Microsoft Entra ID with
   * `DefaultAzureCredential` and signs URLs with a user delegation key.
   */
  accountKey?: string;
  /** Blob endpoint. Defaults to `https://<accountName>.blob.core.windows.net`. */
  endpoint?: string;
  container: string;
  /** Holds private files, so that `container` can allow public access. */
  privateContainer?: string;
  /** Public origin of `container`, with the container's path when it has one. */
  publicUrl?: string;
  defaultVisibility: Visibility;
  /** Lifetime of an upload URL in seconds, at most 900 with an account key. */
  defaultUploadExpiration: number;
  /** Lifetime of a private read URL in seconds, when the caller sets none. */
  defaultReadExpiration: number;
  /**
   * Seconds a storage call may take, retries included. Defaults to 30. A write
   * or a copy gets one more second per MiB, and a download may stall that long
   * between two chunks.
   */
  requestTimeout?: number;
}

export interface Config {
  default: StorageConfig;
  storages?: Record<string, StorageConfig>;
}

export interface Storage {
  config: StorageConfig;
  signer: BlobSigner;
  requestLimit: number;
  publicContainer: ContainerClient;
  privateContainer: ContainerClient;
  isPrivacyVerified: boolean;
}

let storages: ReadonlyMap<string, Storage> | undefined;

interface AuthorizedService {
  service: BlobServiceClient;
  signer: BlobSigner;
}

async function authorize(
  config: StorageConfig,
  requestLimit: number,
): Promise<AuthorizedService> {
  const endpoint =
    config.endpoint ?? `https://${config.accountName}.blob.core.windows.net`;
  if (config.accountKey !== undefined) {
    const credential = new StorageSharedKeyCredential(
      config.accountName,
      config.accountKey,
    );
    return {
      service: new BlobServiceClient(endpoint, credential),
      signer: sharedKeySigner(credential),
    };
  }
  const { DefaultAzureCredential } = await import("@azure/identity");
  const service = new BlobServiceClient(endpoint, new DefaultAzureCredential());
  return {
    service,
    signer: userDelegationSigner(config.accountName, service, requestLimit),
  };
}

function assertExpiration(
  name: string,
  key: "defaultUploadExpiration" | "defaultReadExpiration",
  config: StorageConfig,
  maximum: number,
): void {
  if (config[key] > 0 && config[key] <= maximum) return;
  throw new Error(
    `Storage '${name}': ${key} must be between 1 and ${maximum} seconds with ${
      config.accountKey === undefined ? "Microsoft Entra ID" : "an account key"
    }`,
  );
}

async function connect(name: string, config: StorageConfig): Promise<Storage> {
  const requestLimit =
    (config.requestTimeout ?? DefaultRequestTimeout) * MillisecondsPerSecond;
  const { service, signer } = await authorize(config, requestLimit);
  assertExpiration(
    name,
    "defaultUploadExpiration",
    config,
    signer.maxUploadExpiration,
  );
  assertExpiration(
    name,
    "defaultReadExpiration",
    config,
    signer.maxReadExpiration,
  );
  return {
    config,
    signer,
    requestLimit,
    publicContainer: service.getContainerClient(config.container),
    privateContainer: service.getContainerClient(
      config.privateContainer ?? config.container,
    ),
    isPrivacyVerified: false,
  };
}

export async function openStorages(config: Config): Promise<void> {
  const named = Object.entries(config.storages ?? {});
  if (named.some(([name]) => name === DefaultStorageName))
    throw new Error(`Named storage '${DefaultStorageName}' is reserved`);
  storages = new Map(
    await Promise.all(
      [[DefaultStorageName, config.default] as const, ...named].map(
        async ([name, storage]) =>
          [name, await connect(name, storage)] as const,
      ),
    ),
  );
}

export function closeStorages(): void {
  storages = undefined;
}

export function getStorage(name?: string): Storage {
  if (!storages) throw new Error("Module config is not initialized");
  const storage = storages.get(name ? name : DefaultStorageName);
  if (!storage) throw new Error(`Storage '${name}' not found in configuration`);
  return storage;
}
