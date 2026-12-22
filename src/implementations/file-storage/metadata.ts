const StoredMetadataName = "antelope_metadata";
const OriginName = "antelope_origin";
const UploadOriginPrefix = "upload-";

/** The names and values of a blob's `x-ms-meta-*` headers. */
export type BlobMetadata = Record<string, string>;

/**
 * Writes a file's metadata as one form-encoded header, plus its origin.
 *
 * Azure takes only C# identifiers as metadata names and HTTP lowercases them,
 * so separate headers would lose `tenant-id` and `tenantId`. A header cannot
 * carry a Unicode filename either.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/naming-and-referencing-containers--blobs--and-metadata#metadata-names
 */
export function toBlobMetadata(metadata: BlobMetadata, origin: string) {
  return {
    [StoredMetadataName]: new URLSearchParams(metadata).toString(),
    [OriginName]: origin,
  };
}

/** Reads back a file's metadata; a blob written by another tool keeps its own. */
export function fromBlobMetadata(blob: BlobMetadata): BlobMetadata {
  const stored = blob[StoredMetadataName];
  return stored === undefined
    ? blob
    : Object.fromEntries(new URLSearchParams(stored));
}

export function originOf(blob: BlobMetadata | undefined): string | undefined {
  return blob?.[OriginName];
}

export function withOrigin(blob: BlobMetadata | undefined, origin: string) {
  return { ...blob, [OriginName]: origin };
}

/** The origin an upload URL signs: no proof of promotion, and the declared size. */
export function uploadOrigin(size: number): string {
  return `${UploadOriginPrefix}${size}`;
}

/** The size an upload URL declared, for a blob that still carries that origin. */
export function declaredSize(
  blob: BlobMetadata | undefined,
): number | undefined {
  const origin = originOf(blob);
  return origin?.startsWith(UploadOriginPrefix)
    ? Number(origin.slice(UploadOriginPrefix.length))
    : undefined;
}
