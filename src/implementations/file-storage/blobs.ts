import { type BlockBlobClient, isRestError } from "@azure/storage-blob";
import {
  isStagedKey,
  stripStagingPrefix,
  toStagedKey,
  type UploadRequest,
  type Visibility,
} from "@antelopejs/interface-file-storage";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";

import type { Storage } from "../../storages";
import { withinLimit } from "./time-limits";

const NotFoundStatus = 404;
const ErrorCodeHeader = "x-ms-error-code";
const MissingContainerCode = "ContainerNotFound";
const SurroundingSlashes = /^\/+|\/+$/g;
const TrailingDot = /\.$/;
const VisibilityKeyPrefix = "__visibility__/";
const DotSegments = new Set([".", ".."]);

export function isNotFound(error: unknown): boolean {
  if (isRestError(error))
    return (
      error.statusCode === NotFoundStatus &&
      error.response?.headers.get(ErrorCodeHeader) !== MissingContainerCode
    );
  return false;
}

export function generateResourceKey(request: UploadRequest): string {
  const folder = (request.path ?? "").replace(SurroundingSlashes, "");
  const extension = extname(request.filename).replace(TrailingDot, "");
  const key = `${folder ? `${folder}/` : ""}${randomUUID()}${extension}`;
  const isReserved = isStagedKey(key) || key.startsWith(VisibilityKeyPrefix);
  if (isReserved && !request.visibility)
    throw new Error(
      `Upload path '${folder}' starts with a reserved prefix. Set 'visibility' or 'staging' instead`,
    );
  const visibleKey = request.visibility
    ? `${VisibilityKeyPrefix}${request.visibility}/${key}`
    : key;
  return request.staging ? toStagedKey(visibleKey) : visibleKey;
}

export function visibilityOf(
  resourceKey: string,
  storage: Storage,
): Visibility {
  const key = isStagedKey(resourceKey)
    ? stripStagingPrefix(resourceKey)
    : resourceKey;
  if (key.startsWith(`${VisibilityKeyPrefix}private/`)) return "private";
  if (key.startsWith(`${VisibilityKeyPrefix}public/`)) return "public";
  return storage.config.defaultVisibility;
}

/**
 * Refuses a container whose blobs anyone can read, once per storage.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/get-container-properties
 */
async function assertPrivateContainer(storage: Storage): Promise<void> {
  if (storage.isPrivacyVerified) return;
  const container = storage.privateContainer;
  const { blobPublicAccess } = await withinLimit(
    storage.requestLimit,
    (abortSignal) => container.getProperties({ abortSignal }),
  );
  if (blobPublicAccess !== undefined)
    throw new Error(
      `Container '${container.containerName}' allows public access, so it cannot hold private files`,
    );
  storage.isPrivacyVerified = true;
}

export async function blobOf(
  resourceKey: string,
  storage: Storage,
): Promise<BlockBlobClient> {
  if (resourceKey.split("/").some((segment) => DotSegments.has(segment)))
    throw new Error(`Resource key '${resourceKey}' holds a relative segment`);
  if (visibilityOf(resourceKey, storage) === "public")
    return storage.publicContainer.getBlockBlobClient(resourceKey);
  await assertPrivateContainer(storage);
  return storage.privateContainer.getBlockBlobClient(resourceKey);
}
