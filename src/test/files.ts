import assert from "node:assert/strict";
import {
  CreateReadUrl,
  CreateUploadUrl,
  type PresignedUploadResponse,
  type UploadRequest,
} from "@antelopejs/interface-file-storage";

export const Original = "original bytes";
export const Replacement = "replaced bytes";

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

export async function uploadFile(
  changes?: Partial<UploadRequest>,
): Promise<PresignedUploadResponse> {
  const upload = await CreateUploadUrl(fileRequest(changes));
  const response = await put(upload, Original);
  assert.equal(response.status, 201, await response.text());
  return upload;
}

export async function contentOf(resourceKey: string): Promise<string> {
  const response = await fetch((await CreateReadUrl(resourceKey)).url);
  const content = await response.text();
  assert.equal(response.status, 200, content);
  return content;
}
