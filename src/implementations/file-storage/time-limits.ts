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

/**
 * Streams a download that fails when the server stops sending for `limit`
 * milliseconds. Time the reader spends on a chunk does not count. A connection
 * lost between two reads fails the next one, and destroying the stream closes
 * the connection at once.
 */
export function streamWithinLimit(
  source: Readable,
  limit: number,
  controller: AbortController,
): Readable {
  source.on("error", () => {});
  const chunks: AsyncIterator<Buffer> = source[Symbol.asyncIterator]();
  return new Readable({
    read() {
      withinLimit(limit, () => chunks.next(), controller).then(
        (chunk) => this.push(chunk.done ? null : chunk.value),
        (error: unknown) =>
          this.destroy(
            error instanceof Error ? error : new Error(String(error)),
          ),
      );
    },
    destroy(error, callback) {
      source.destroy();
      callback(error);
    },
  });
}
