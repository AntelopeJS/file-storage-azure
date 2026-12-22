import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate } from "selfsigned";

export interface Certificate {
  key: string;
  cert: string;
  folder: string;
  keyPath: string;
  certPath: string;
}

/**
 * Makes a certificate for this run only. Azurite takes Microsoft Entra ID tokens
 * over HTTPS alone, as the Azure SDK sends them.
 */
export async function createCertificate(): Promise<Certificate> {
  const folder = await mkdtemp(join(tmpdir(), "file-storage-azure-"));
  const { private: key, cert } = await generate(
    [{ name: "commonName", value: "localhost" }],
    {
      keySize: 2048,
      extensions: [
        { name: "basicConstraints", cA: true },
        {
          name: "subjectAltName",
          altNames: [
            { type: 2, value: "localhost" },
            { type: 7, ip: "127.0.0.1" },
          ],
        },
      ],
    },
  );
  const keyPath = join(folder, "key.pem");
  const certPath = join(folder, "cert.pem");
  await Promise.all([writeFile(keyPath, key), writeFile(certPath, cert)]);
  return { key, cert, folder, keyPath, certPath };
}
