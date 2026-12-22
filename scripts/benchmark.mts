import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import {
  BlobSASPermissions,
  BlobServiceClient,
  type ContainerClient,
  newPipeline,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";

import { startStandIn } from "./stand-in/index.mts";

const Rounds = 9;
const CallsPerRound = 200;
const Concurrencies = [1, 4, 16, 64, 256];
const SmallBody = "x".repeat(1024);
const LargeSize = 64 * 1024 * 1024;
const CopyRounds = 5;
const ServiceVersion = "2026-04-06";
/** The standard headers after `Content-Length` in a Shared Key signature. */
const EmptyHeadersToSign = 8;
const environment = new Map(Object.entries(process.env));

interface Side {
  name: string;
  call: (index: number) => Promise<void>;
}

interface Sample {
  milliseconds: number;
  cpu: number;
  connections: number;
}

let openedConnections = 0;
subscribe("net.client.socket", () => openedConnections++);

async function measure(run: () => Promise<void>): Promise<Sample> {
  const cpu = process.cpuUsage();
  const openedBefore = openedConnections;
  const startedAt = performance.now();
  await run();
  const milliseconds = performance.now() - startedAt;
  const { user, system } = process.cpuUsage(cpu);
  return {
    milliseconds,
    cpu: (user + system) / 1000,
    connections: openedConnections - openedBefore,
  };
}

/** Makes `calls` calls with at most `concurrency` in flight. */
async function inFlight(
  side: Side,
  calls: number,
  concurrency: number,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < calls) await side.call(next++);
    }),
  );
}

function summary(values: number[]): string {
  const sorted = values.toSorted((left, right) => left - right);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const [low = 0, high = 0] = [sorted[0], sorted.at(-1)];
  return `${median.toFixed(2)} (${low.toFixed(2)}-${high.toFixed(2)})`;
}

/** Alternates the sides so that warm-up and drift favor neither. */
async function compare(
  title: string,
  sides: Side[],
  calls: number,
  concurrency: number,
  rounds = Rounds,
): Promise<void> {
  const samples = new Map(sides.map((side) => [side, new Array<Sample>()]));
  for (let round = -1; round < rounds; round++)
    for (const side of round % 2 === 0 ? sides : sides.toReversed()) {
      const sample = await measure(() => inFlight(side, calls, concurrency));
      if (round >= 0) samples.get(side)?.push(sample);
    }
  process.stdout.write(
    `\n### ${title}\n\n| Side | ms per call | client CPU ms per call | calls per second | connections opened |\n| --- | --- | --- | --- | --- |\n`,
  );
  for (const [side, taken] of samples) {
    const perCall = taken.map((sample) => sample.milliseconds / calls);
    const cells = [
      side.name,
      summary(perCall.map((value) => value * concurrency)),
      summary(taken.map((sample) => sample.cpu / calls)),
      summary(perCall.map((value) => 1000 / value)),
      summary(taken.map((sample) => sample.connections)),
    ];
    process.stdout.write(`| ${cells.join(" | ")} |\n`);
  }
}

/** The least a module without the official client has to do for one call. */
function signedFetch(
  endpoint: string,
  accountName: string,
  accountKey: string,
): (method: string, path: string, body?: string) => Promise<void> {
  const key = Buffer.from(accountKey, "base64");
  return async (method, path, body) => {
    const url = new URL(`${endpoint}/${path}`);
    const headers: [string, string][] = [
      ...(body === undefined
        ? []
        : ([["x-ms-blob-type", "BlockBlob"]] satisfies [string, string][])),
      ["x-ms-date", new Date().toUTCString()],
      ["x-ms-version", ServiceVersion],
    ];
    const toSign = [
      `${method}\n\n\n${body?.length ?? ""}${"\n".repeat(EmptyHeadersToSign)}`,
      ...headers.map(([name, value]) => `${name}:${value}`),
      `/${accountName}${url.pathname}`,
    ].join("\n");
    const signature = createHmac("sha256", key).update(toSign).digest("base64");
    const response = await fetch(url, {
      method,
      body: body === undefined ? null : Buffer.from(body),
      headers: [
        ...headers,
        ["Authorization", `SharedKey ${accountName}:${signature}`],
      ],
    });
    assert.ok(response.ok, `${method} ${response.status}`);
    await response.arrayBuffer();
  };
}

async function compareClients(
  official: ContainerClient,
  plain: ReturnType<typeof signedFetch>,
): Promise<void> {
  const container = official.containerName;
  const existing = official.getBlockBlobClient("existing");
  const read = async (): Promise<void> => {
    const { contentLength } = await existing.getProperties();
    assert.equal(contentLength, SmallBody.length);
  };
  const write = async (index: number): Promise<void> => {
    await official
      .getBlockBlobClient(`official-${index}`)
      .upload(SmallBody, SmallBody.length);
  };
  for (const concurrency of [1, 32]) {
    const calls = `${concurrency} in flight`;
    await compare(
      `Official client or plain fetch, HEAD, ${calls}`,
      [
        { name: "official client", call: read },
        {
          name: "plain fetch",
          call: () => plain("HEAD", `${container}/existing`),
        },
      ],
      CallsPerRound,
      concurrency,
    );
    await compare(
      `Official client or plain fetch, 1 KiB PUT, ${calls}`,
      [
        { name: "official client", call: write },
        {
          name: "plain fetch",
          call: (index) =>
            plain("PUT", `${container}/plain-${index}`, SmallBody),
        },
      ],
      CallsPerRound,
      concurrency,
    );
  }
}

async function compareConnections(
  reused: ContainerClient,
  fresh: ContainerClient,
): Promise<void> {
  const head =
    (container: ContainerClient): Side["call"] =>
    async () => {
      await container.getBlockBlobClient("existing").getProperties();
    };
  const sides = [
    { name: "reused connections", call: head(reused) },
    { name: "a connection per call", call: head(fresh) },
  ];
  for (const concurrency of [1, 32])
    await compare(
      `Connection reuse, HEAD, ${concurrency} in flight`,
      sides,
      CallsPerRound,
      concurrency,
    );
  for (const concurrency of Concurrencies)
    await compare(
      `Concurrency ${concurrency}, HEAD`,
      sides.slice(0, 1),
      1024,
      concurrency,
    );
}

async function comparePromotion(container: ContainerClient): Promise<void> {
  const source = container.getBlockBlobClient("large");
  await source.upload(Buffer.alloc(LargeSize, 1), LargeSize);
  const sourceUrl = await source.generateSasUrl({
    permissions: BlobSASPermissions.parse("r"),
    expiresOn: new Date(Date.now() + 3_600_000),
  });
  const verify = async (key: string): Promise<void> => {
    const copy = container.getBlockBlobClient(key);
    assert.equal((await copy.getProperties()).contentLength, LargeSize);
    await copy.delete();
  };
  await compare(
    "Promotion of a 64 MiB file",
    [
      {
        name: "copy inside the storage",
        call: async () => {
          const key = randomUUID();
          await container.getBlockBlobClient(key).syncUploadFromURL(sourceUrl);
          await verify(key);
        },
      },
      {
        name: "stream through the server",
        call: async () => {
          const key = randomUUID();
          const { readableStreamBody } = await source.download();
          assert.ok(readableStreamBody);
          await container
            .getBlockBlobClient(key)
            .upload(() => readableStreamBody, LargeSize);
          await verify(key);
        },
      },
    ],
    1,
    1,
    CopyRounds,
  );
}

function required(name: string): string {
  const value = environment.get(name);
  assert.ok(value, `Set ${name}`);
  return value;
}

async function benchmark(endpoint: string): Promise<void> {
  const accountName = required("AZURE_TEST_ACCOUNT_NAME");
  const accountKey = required("AZURE_TEST_ACCOUNT_KEY");
  const credential = new StorageSharedKeyCredential(accountName, accountKey);
  const name = required("AZURE_TEST_PRIVATE_CONTAINER");
  const container = new BlobServiceClient(
    endpoint,
    credential,
  ).getContainerClient(name);
  const closing = newPipeline(credential);
  closing.factories.unshift({
    create: (next) => ({
      sendRequest: (request) => {
        request.headers.set("Connection", "close");
        return next.sendRequest(request);
      },
    }),
  });
  const withoutReuse = new BlobServiceClient(
    endpoint,
    closing,
  ).getContainerClient(name);
  await container
    .getBlockBlobClient("existing")
    .upload(SmallBody, SmallBody.length);
  await compareClients(
    container,
    signedFetch(endpoint, accountName, accountKey),
  );
  await compareConnections(container, withoutReuse);
  await comparePromotion(container);
}

/** Measures in a process of its own, so that the stand-in's CPU is not counted. */
async function benchmarkOnStandIn(): Promise<void> {
  const standIn = await startStandIn();
  try {
    const child = spawn(process.execPath, process.argv.slice(1), {
      env: { ...process.env, ...standIn.accountKey },
      stdio: "inherit",
    });
    await once(child, "exit");
    process.exitCode = child.exitCode ?? 1;
  } finally {
    standIn.stop();
  }
}

const endpoint = environment.get("AZURE_TEST_ENDPOINT");
await (endpoint === undefined ? benchmarkOnStandIn() : benchmark(endpoint));
