import {
  type BlobGetPropertiesResponse,
  type BlockBlobClient,
  type BlockBlobSyncUploadFromURLOptions,
  isRestError,
} from "@azure/storage-blob";
import {
  FileConflictError,
  FileNotFoundError,
} from "@antelopejs/interface-file-storage";
import { createHash } from "node:crypto";

import type { Storage } from "../../storages";
import { isNotFound } from "./blobs";
import { declaredSize, originOf, withOrigin } from "./metadata";
import { transferLimit, withinLimit } from "./time-limits";

const MillisecondsPerSecond = 1000;
const ClockTolerance = 15 * 60;

export const CreateOnly = { ifNoneMatch: "*" };

export async function propertiesOf(
  blob: BlockBlobClient,
  storage: Storage,
): Promise<BlobGetPropertiesResponse | undefined> {
  try {
    return await withinLimit(storage.requestLimit, (abortSignal) =>
      blob.getProperties({ abortSignal }),
    );
  } catch (error: unknown) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function isPublished(
  blob: BlockBlobClient,
  storage: Storage,
  origin: string,
): Promise<boolean> {
  const properties = await propertiesOf(blob, storage);
  if (!properties) return false;
  if (originOf(properties.metadata) !== origin)
    throw new FileConflictError(blob.name);
  return true;
}

/**
 * Runs a create-only write. When it fails, the stored blob settles the outcome:
 * one with this origin is this write, whose answer was lost, and any other one
 * is a conflict.
 */
export async function publish(
  blob: BlockBlobClient,
  storage: Storage,
  origin: string,
  write: () => Promise<void>,
): Promise<void> {
  try {
    await write();
  } catch (error: unknown) {
    if (await isPublished(blob, storage, origin)) return;
    throw error;
  }
}

export async function deleteBlob(
  blob: BlockBlobClient,
  storage: Storage,
): Promise<void> {
  await withinLimit(storage.requestLimit, (abortSignal) =>
    blob.deleteIfExists({ abortSignal, deleteSnapshots: "include" }),
  );
}

export interface CopySource {
  blob: BlockBlobClient;
  properties: BlobGetPropertiesResponse;
}

type CopyOptions = Pick<
  BlockBlobSyncUploadFromURLOptions,
  "conditions" | "metadata"
>;

/**
 * Copies a blob inside Azure in one request, which stores bytes, properties and
 * metadata together. It takes up to 5,000 MiB, as a single upload does. Only
 * Azure receives the source URL, whose lifetime also covers a server clock that
 * runs up to 15 minutes slow, as far as Azure accepts a Shared Key request.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob-from-url
 */
export async function copyBlob(
  source: CopySource,
  destination: BlockBlobClient,
  storage: Storage,
  options: CopyOptions,
): Promise<void> {
  const { contentLength = 0, etag } = source.properties;
  const limit = transferLimit(storage.requestLimit, contentLength);
  await withinLimit(limit, async (abortSignal) => {
    const { url } = await storage.signer.signRead(
      source.blob,
      Math.ceil(limit / MillisecondsPerSecond) + ClockTolerance,
    );
    const request = { ...options, abortSignal };
    await destination.syncUploadFromURL(
      url,
      etag === undefined
        ? request
        : { ...request, sourceConditions: { ifMatch: etag } },
    );
  });
}

function promotionOrigin(
  source: BlockBlobClient,
  destination: BlockBlobClient,
): string {
  const identity = [source.containerName, source.name, destination.name];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function assertDeclaredSize(source: CopySource): void {
  const declared = declaredSize(source.properties.metadata);
  if (declared === undefined || declared === source.properties.contentLength)
    return;
  throw new Error(
    `File '${source.blob.name}' holds ${source.properties.contentLength} bytes, but its upload declared ${declared}`,
  );
}

export async function promote(
  blob: BlockBlobClient,
  destination: BlockBlobClient,
  storage: Storage,
): Promise<void> {
  const origin = promotionOrigin(blob, destination);
  if (!(await isPublished(destination, storage, origin))) {
    const properties = await propertiesOf(blob, storage);
    if (!properties) {
      if (await isPublished(destination, storage, origin)) return;
      throw new FileNotFoundError(blob.name);
    }
    const source = { blob, properties };
    assertDeclaredSize(source);
    try {
      await publish(destination, storage, origin, () =>
        copyBlob(source, destination, storage, {
          conditions: CreateOnly,
          metadata: withOrigin(properties.metadata, origin),
        }),
      );
    } catch (error: unknown) {
      if (isRestError(error) && !(await propertiesOf(blob, storage)))
        throw new FileNotFoundError(blob.name);
      throw error;
    }
    if (!(await isPublished(destination, storage, origin)))
      throw new Error(`Promotion of '${blob.name}' could not be verified`);
  }
  await deleteBlob(blob, storage);
}
