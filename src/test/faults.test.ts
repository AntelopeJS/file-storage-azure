import {
  CreateReadUrl,
  CreateUploadUrl,
  DeleteFile,
  FileConflictError,
  FileExists,
  FileNotFoundError,
  GetFileMetadata,
  MoveFile,
  PromoteFile,
  ReadFile,
  stripStagingPrefix,
  WriteFile,
} from "@antelopejs/interface-file-storage";
import {
  BlobServiceClient,
  type BlockBlobClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import assert from "node:assert/strict";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import {
  AccountName,
  DefaultStorage,
  PrivateContainer,
  ProxiedTimeout,
  StandInKey,
  UsesAccountKey,
} from "./environment";
import {
  contentOf,
  fileRequest,
  Original,
  Replacement,
  uploadFile,
} from "./files";
import {
  describeWithProxy,
  type Exchange,
  type FaultProxy,
  type Reply,
} from "./proxy";

const Proxied = "proxied";
const TimeLimit = { message: /did not answer within 1000 ms/ };
const LongestCall = ProxiedTimeout * 1000 + 1000;

function blobAround(resourceKey: string): BlockBlobClient {
  return new BlobServiceClient(
    DefaultStorage.endpoint ?? "",
    new StorageSharedKeyCredential(AccountName, StandInKey ?? ""),
  )
    .getContainerClient(PrivateContainer)
    .getBlockBlobClient(resourceKey);
}

function isWrite({ method, url }: Exchange): boolean {
  return method === "PUT" && !url.searchParams.has("comp");
}

function writeOriginal(staging = false): Promise<{ resourceKey: string }> {
  return WriteFile(
    fileRequest({ staging }),
    Buffer.from(Original),
    undefined,
    Proxied,
  );
}

function loseFirstAnswer(proxy: FaultProxy): void {
  let isLost = false;
  proxy.intercept(async (exchange) => {
    const reply = await exchange.forward();
    if (isLost || !isWrite(exchange)) return reply;
    isLost = true;
    exchange.response.destroy();
    return undefined;
  });
}

function sendFirstBytes(
  proxy: FaultProxy,
  afterwards?: (response: Exchange["response"]) => void,
): void {
  proxy.intercept(async ({ forward, response }) => {
    const reply = await forward();
    response.writeHead(reply.status, reply.headers);
    response.write(reply.body.subarray(0, 4));
    afterwards?.(response);
    return undefined;
  });
}

function raceWrites(proxy: FaultProxy): Promise<string> {
  return new Promise((resolve) => {
    proxy.intercept(async (exchange) => {
      if (isWrite(exchange)) {
        const key = decodeURIComponent(
          exchange.url.pathname.split(`/${PrivateContainer}/`)[1] ?? "",
        );
        await blobAround(key).upload(Replacement, Replacement.length);
        resolve(key);
      }
      return exchange.forward();
    });
  });
}

async function assertBounded(call: () => Promise<void>): Promise<void> {
  const startedAt = performance.now();
  await assert.rejects(call(), TimeLimit);
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed < LongestCall, `took ${elapsed} ms`);
}

/**
 * Answers as an overloaded Azure does.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/common-rest-api-error-codes
 */
function serverBusy(): Reply {
  return {
    status: 503,
    headers: { "x-ms-error-code": "ServerBusy" },
    body: Buffer.alloc(0),
  };
}

describeWithProxy("server writes", (proxy) => {
  it("conflict with a concurrent writer and leave its bytes", async () => {
    const raced = raceWrites(proxy);
    await assert.rejects(writeOriginal(), FileConflictError);
    assert.equal(await contentOf(await raced), Replacement);
  });

  it("succeed when the storage stored the file but its answer was lost", async () => {
    loseFirstAnswer(proxy);
    const { resourceKey } = await writeOriginal();
    assert.equal(await contentOf(resourceKey), Original);
  });
});

describeWithProxy("promotion", (proxy) => {
  it("keeps the metadata of a file that another tool wrote", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    const metadata = { owner: "tool" };
    await blobAround(resourceKey).upload(Original, Original.length, {
      metadata,
    });
    const promoted = await PromoteFile(resourceKey, Proxied);
    const stored = await GetFileMetadata(promoted.resourceKey);
    assert.deepEqual(stored.metadata, metadata);
  });

  it("conflicts with a concurrent writer and keeps both files", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    const raced = raceWrites(proxy);
    await assert.rejects(PromoteFile(resourceKey, Proxied), FileConflictError);
    assert.equal(await raced, stripStagingPrefix(resourceKey));
    assert.equal(await contentOf(await raced), Replacement);
    assert.equal(await contentOf(resourceKey), Original);
  });

  it("succeeds when the storage copied the file but its answer was lost", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    loseFirstAnswer(proxy);
    const promoted = await PromoteFile(resourceKey, Proxied);
    assert.equal(await contentOf(promoted.resourceKey), Original);
    assert.equal(await FileExists(resourceKey), false);
  });

  it("gives concurrent callers the same file", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    const results = await Promise.all(
      Array.from({ length: 4 }, () => PromoteFile(resourceKey, Proxied)),
    );
    const keys = new Set(results.map((result) => result.resourceKey));
    assert.deepEqual([...keys], [stripStagingPrefix(resourceKey)]);
    assert.equal(await contentOf(stripStagingPrefix(resourceKey)), Original);
  });

  it("cleans up on a retry without copying the file again", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    let copies = 0;
    proxy.intercept((exchange) => {
      if (isWrite(exchange)) copies++;
      return exchange.method === "DELETE"
        ? Promise.resolve({ ...serverBusy(), status: 403 })
        : exchange.forward();
    });
    await assert.rejects(PromoteFile(resourceKey, Proxied));
    assert.equal(await contentOf(resourceKey), Original);
    proxy.intercept((exchange) => {
      if (isWrite(exchange)) copies++;
      return exchange.forward();
    });
    await PromoteFile(resourceKey, Proxied);
    assert.equal(copies, 1);
    assert.equal(await FileExists(resourceKey), false);
  });

  it("succeeds on a server whose clock runs two minutes slow", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    const now = Date.now;
    Date.now = () => now() - 120_000;
    try {
      await PromoteFile(resourceKey);
    } finally {
      Date.now = now;
    }
    assert.equal(await contentOf(stripStagingPrefix(resourceKey)), Original);
  });

  it("reports a source deleted before the copy as missing", async () => {
    const { resourceKey } = await uploadFile({ staging: true });
    proxy.intercept(async (exchange) => {
      if (isWrite(exchange)) await DeleteFile(resourceKey);
      return exchange.forward();
    });
    await assert.rejects(PromoteFile(resourceKey, Proxied), FileNotFoundError);
    assert.equal(await FileExists(stripStagingPrefix(resourceKey)), false);
  });

  it("refuses a file larger than the size its upload signed", async () => {
    const { resourceKey, headers } = await uploadFile({ staging: true });
    const metadata = Object.fromEntries(
      Object.entries(headers)
        .filter(([name]) => name.startsWith("x-ms-meta-"))
        .map(([name, value]) => [name.replace("x-ms-meta-", ""), value]),
    );
    const larger = Original.repeat(2);
    await blobAround(resourceKey).upload(larger, larger.length, { metadata });
    await assert.rejects(PromoteFile(resourceKey), {
      message: /holds 28 bytes, but its upload declared 14/,
    });
    assert.equal(await FileExists(stripStagingPrefix(resourceKey)), false);
  });
});

describeWithProxy("moves", (proxy) => {
  it("do nothing when the source is deleted before the copy", async () => {
    const { resourceKey } = await uploadFile();
    const moved = `${resourceKey}.moved`;
    proxy.intercept(async (exchange) => {
      if (isWrite(exchange)) await DeleteFile(resourceKey);
      return exchange.forward();
    });
    await MoveFile(resourceKey, moved, Proxied);
    assert.equal(await FileExists(moved), false);
  });
});

describeWithProxy("connections", (proxy) => {
  it("are reused by sequential calls", async () => {
    const { resourceKey } = await writeOriginal();
    proxy.connections = 0;
    proxy.requests.length = 0;
    for (let call = 0; call < 10; call++) {
      await GetFileMetadata(resourceKey, Proxied);
      await text((await ReadFile(resourceKey, Proxied)).body);
    }
    assert.equal(proxy.requests.length, 20);
    assert.ok(proxy.connections <= 1, `${proxy.connections}`);
  });

  it("grow with the calls in flight, not with the calls made", async () => {
    const callers = 8;
    const { resourceKey } = await writeOriginal();
    proxy.connections = 0;
    await Promise.all(
      Array.from({ length: callers }, async () => {
        for (let call = 0; call < 10; call++)
          await FileExists(resourceKey, Proxied);
      }),
    );
    assert.ok(proxy.connections <= callers, `${proxy.connections}`);
  });

  it("are released when a reader abandons a file before reading it", async () => {
    const { resourceKey } = await uploadFile();
    const { body } = await ReadFile(resourceKey, Proxied);
    const closed = new Promise((resolve) => body.once("close", resolve));
    body.destroy();
    await closed;
    assert.equal(await FileExists(resourceKey, Proxied), true);
  });

  it("fail the next read when they are lost before it", async () => {
    const { resourceKey } = await uploadFile();
    sendFirstBytes(proxy, (response) => {
      setTimeout(() => response.destroy(), 50);
    });
    const { body } = await ReadFile(resourceKey, Proxied);
    await sleep(300);
    await assert.rejects(text(body), { name: "AbortError" });
  });

  it("are released at once when a reader abandons a stalled download", async () => {
    const { resourceKey } = await uploadFile();
    const stalled = new Promise<Exchange["response"]>((resolve) => {
      sendFirstBytes(proxy, resolve);
    });
    const { body } = await ReadFile(resourceKey, Proxied);
    await once(body.resume(), "data");
    const startedAt = performance.now();
    body.destroy();
    await once(await stalled, "close");
    const elapsed = performance.now() - startedAt;
    assert.ok(elapsed < ProxiedTimeout * 500, `took ${elapsed} ms`);
  });

  it("carry one delegation key for many signatures", async () => {
    await Promise.all(
      Array.from({ length: 10 }, () =>
        CreateReadUrl("file.txt", undefined, Proxied),
      ),
    );
    const keys = proxy.requests.filter((request) =>
      request.endsWith("userdelegationkey"),
    );
    assert.ok(keys.length <= (UsesAccountKey ? 0 : 1), `${keys.length}`);
  });
});

describeWithProxy("time limits", (proxy) => {
  it("end every call to a storage that never answers", async () => {
    const staged = await uploadFile({ staging: true });
    proxy.intercept(() => Promise.resolve(undefined));
    const { resourceKey } = staged;
    const calls = [
      async () => {
        await FileExists(resourceKey, Proxied);
      },
      async () => {
        await GetFileMetadata(resourceKey, Proxied);
      },
      async () => {
        await ReadFile(resourceKey, Proxied);
      },
      async () => {
        await PromoteFile(resourceKey, Proxied);
      },
      () => DeleteFile(resourceKey, Proxied),
      () => MoveFile(resourceKey, "moved.txt", Proxied),
    ];
    await Promise.all(calls.map((call) => assertBounded(call)));
  });

  it("end a call to a storage that keeps failing", async () => {
    proxy.intercept(() => Promise.resolve(serverBusy()));
    await assertBounded(async () => {
      await FileExists("file.txt", Proxied);
    });
  });

  it("leave room to retry a storage that recovers", async () => {
    let failures = 1;
    proxy.intercept((exchange) =>
      failures-- > 0 ? Promise.resolve(serverBusy()) : exchange.forward(),
    );
    assert.equal(await FileExists("absent.txt", Proxied), false);
  });

  it("end a download that stalls midway", async () => {
    const { resourceKey } = await uploadFile();
    sendFirstBytes(proxy);
    const { body } = await ReadFile(resourceKey, Proxied);
    await assertBounded(async () => {
      await text(body);
    });
  });

  it("let a reader pause for longer than the limit", async () => {
    const { resourceKey } = await uploadFile();
    const { body } = await ReadFile(resourceKey, Proxied);
    await new Promise((resolve) => setTimeout(resolve, LongestCall));
    assert.equal(await text(body), Original);
  });

  it("end an unanswered delegation key request, then ask for the key again", async function () {
    if (UsesAccountKey) this.skip();
    const sign = async (): Promise<void> => {
      await CreateUploadUrl(fileRequest(), undefined, "unanswered");
    };
    proxy.intercept((exchange) =>
      exchange.url.searchParams.get("comp") === "userdelegationkey"
        ? Promise.resolve(undefined)
        : exchange.forward(),
    );
    await assertBounded(sign);
    assert.equal(proxy.requests.at(-1), "POST userdelegationkey");
    proxy.intercept((exchange) => exchange.forward());
    await sleep(100);
    await sign();
  });
});
