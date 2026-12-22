import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";

import type { Certificate } from "./certificate.mts";

const StartTimeout = 30_000;
const ListeningMessage = /successfully listens on https:\/\/127\.0\.0\.1:(\d+)/;

export interface Azurite {
  child: ChildProcess;
  port: number;
}

/** Starts the Blob service of Azurite in memory, with Entra ID tokens enabled. */
export function startAzurite(
  certificate: Certificate,
  account: string,
): Promise<Azurite> {
  const entry = createRequire(import.meta.url).resolve(
    "azurite/dist/src/blob/main.js",
  );
  const child = spawn(
    process.execPath,
    [
      entry,
      "--blobHost=127.0.0.1",
      "--blobPort=0",
      `--cert=${certificate.certPath}`,
      `--key=${certificate.keyPath}`,
      "--oauth=basic",
      "--inMemoryPersistence",
      "--disableTelemetry",
    ],
    {
      env: { ...process.env, AZURITE_ACCOUNTS: account },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return new Promise((resolve, reject) => {
    let output = "";
    const fail = (): void => {
      child.kill();
      reject(new Error(`Azurite did not start:\n${output}`));
    };
    const timer = setTimeout(fail, StartTimeout);
    child.once("exit", fail);
    const read = (chunk: Buffer): void => {
      output += chunk.toString();
      const port = ListeningMessage.exec(output)?.[1];
      if (port === undefined) return;
      clearTimeout(timer);
      child.off("exit", fail);
      child.stdout.off("data", read).resume();
      resolve({ child, port: Number(port) });
    };
    child.stdout.on("data", read);
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  });
}
