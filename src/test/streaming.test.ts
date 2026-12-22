import {
  CreateUploadUrl,
  DeleteFile,
  PromoteFile,
  ReadFile,
} from "@antelopejs/interface-file-storage";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:https";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { fileRequest } from "./files";

const Megabyte = 1024 * 1024;
const FileSize = 128 * Megabyte;
const MemoryBudget = 32 * Megabyte;
const ChunksPerPause = 200;

function* megabytes(): Generator<Buffer> {
  for (let index = 0; index < FileSize / Megabyte; index++)
    yield Buffer.alloc(Megabyte, index);
}

function expectedHash(): string {
  const hash = createHash("sha256");
  for (const chunk of megabytes()) hash.update(chunk);
  return hash.digest("hex");
}

/** Tracks the most memory in use for buffers since it was called. */
function watchBuffers(): () => number {
  const { arrayBuffers: before } = process.memoryUsage();
  let peak = before;
  return () => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers);
    return peak - before;
  };
}

describe("large files", () => {
  it("stream to the client and through a promotion with bounded memory", async () => {
    const upload = await CreateUploadUrl(
      fileRequest({ size: FileSize, staging: true }),
    );
    const put = request(upload.uploadUrl, {
      method: "PUT",
      headers: upload.headers,
    });
    Readable.from(megabytes(), { objectMode: false }).pipe(put);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      put.once("response", resolve).once("error", reject);
    });
    response.resume();
    assert.equal(response.statusCode, 201);

    const promotionMemory = watchBuffers();
    const sampler = setInterval(promotionMemory, 5);
    const { resourceKey } = await PromoteFile(upload.resourceKey);
    clearInterval(sampler);
    assert.ok(promotionMemory() < MemoryBudget, `${promotionMemory()} bytes`);

    const expected = expectedHash();
    global.gc?.();
    const readMemory = watchBuffers();
    const hash = createHash("sha256");
    const file = await ReadFile(resourceKey);
    assert.equal(file.size, FileSize);
    let chunks = 0;
    for await (const chunk of file.body) {
      assert.ok(chunk instanceof Buffer);
      hash.update(chunk);
      readMemory();
      if (++chunks % ChunksPerPause === 0) await sleep(10);
    }
    assert.equal(hash.digest("hex"), expected);
    assert.ok(readMemory() < MemoryBudget, `${readMemory()} bytes`);
    await DeleteFile(resourceKey);
  });
});
