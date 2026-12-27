import { Readable } from "node:stream";

const MillisecondsPerSecond = 1000;
const SlowestBytesPerSecond = 1024 * 1024;

export function transferLimit(requestLimit: number, bytes: number): number {
  return requestLimit + (bytes / SlowestBytesPerSecond) * MillisecondsPerSecond;
}

/**
 * Runs a storage call, retries included, and rejects once `limit` milliseconds
 * have passed. The SDK sets no client-side timeout of its own, so a server that
 * accepts a connection and never answers would otherwise hold the caller.
 */
export function withinLimit<Result>(
  limit: number,
  run: (signal: AbortSignal) => Promise<Result>,
  controller = new AbortController(),
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Azure Blob Storage did not answer within ${limit} ms`));
      controller.abort();
    }, limit);
    run(controller.signal)
      .finally(() => clearTimeout(timer))
      .then(resolve, reject);
  });
}

async function* chunksWithinLimit(
  source: AsyncIterator<Buffer>,
  limit: number,
  controller: AbortController,
): AsyncGenerator<Buffer> {
  for (;;) {
    const chunk = await withinLimit(limit, () => source.next(), controller);
    if (chunk.done) return;
    yield chunk.value;
  }
}

/**
 * Streams a download that fails when the server stops sending for `limit`
 * milliseconds. Time the reader spends on a chunk does not count. A connection
 * lost between two reads fails the next one.
 */
export function streamWithinLimit(
  source: Readable,
  limit: number,
  controller: AbortController,
): Readable {
  source.on("error", () => {});
  const body = Readable.from(
    chunksWithinLimit(source[Symbol.asyncIterator](), limit, controller),
    { objectMode: false },
  );
  return body.once("close", () => source.destroy());
}
