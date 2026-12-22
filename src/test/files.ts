import assert from "node:assert/strict";
import {
  CreateReadUrl,
  CreateUploadUrl,
  type PresignedUploadResponse,
  type UploadRequest,
} from "@antelopejs/interface-file-storage";

export const Original = "original bytes";
export const Replacement = "replaced bytes";
const MissingStatus = 404;

/** Builds a request for a file that holds `Original`, or as many bytes. */
export function fileRequest(
  changes: Partial<UploadRequest> = {},
): UploadRequest {
  return {
    filename: "report.txt",
    mimetype: "text/plain",
    size: Original.length,
    path: "provider-tests",
    ...changes,
  };
}

export function put(
  upload: PresignedUploadResponse,
  body: string,
  headers = upload.headers,
): Promise<Response> {
  return fetch(upload.uploadUrl, { method: "PUT", headers, body });
}

/** Uploads `Original` through a signed URL. */
export async function uploadFile(
  changes?: Partial<UploadRequest>,
  storage?: string,
): Promise<PresignedUploadResponse> {
  const upload = await CreateUploadUrl(
    fileRequest(changes),
    undefined,
    storage,
  );
  const response = await put(upload, Original);
  assert.equal(response.status, 201, await response.text());
  return upload;
}

/** Reads a file through its read URL; `undefined` when none exists. */
export async function contentOf(
  resourceKey: string,
): Promise<string | undefined> {
  const response = await fetch((await CreateReadUrl(resourceKey)).url);
  const content = await response.text();
  if (response.status === MissingStatus) return undefined;
  assert.equal(response.status, 200, content);
  return content;
}
