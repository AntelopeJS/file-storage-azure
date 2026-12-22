import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
  BlobServiceClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";

import { startAzurite } from "./azurite.mts";
import { createCertificate } from "./certificate.mts";
import { startGateway } from "./gateway.mts";
import { IdentityHeader, startIdentityEndpoint } from "./identity.mts";
import { listen } from "./listen.mts";

const AccountName = "teststorage";
const AccountKeyBytes = 64;
const PublicContainer = "app-files";
const PrivateContainer = "app-private-files";

export type TestEnvironment = Record<string, string>;

export interface StandIn {
  /** Variables of a run that signs with the account key. */
  accountKey: TestEnvironment;
  /** Variables of a run that signs with a user delegation key. */
  entra: TestEnvironment;
  stop: () => void;
}

async function createContainers(
  endpoint: string,
  accountKey: string,
): Promise<void> {
  const service = new BlobServiceClient(
    endpoint,
    new StorageSharedKeyCredential(AccountName, accountKey),
  );
  await service.getContainerClient(PublicContainer).create({ access: "blob" });
  await service.getContainerClient(PrivateContainer).create();
}

/** Finds a port for the proxy that the tests start in their own process. */
async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  server.close();
  return port;
}

/** Starts everything a test run needs in place of an Azure account. */
export async function startStandIn(): Promise<StandIn> {
  const accountKey = randomBytes(AccountKeyBytes).toString("base64");
  const certificate = await createCertificate();
  const azurite = await startAzurite(
    certificate,
    `${AccountName}:${accountKey}`,
  );
  const gateway = await startGateway(certificate, azurite.port);
  const identity = await startIdentityEndpoint();
  const endpoint = `https://127.0.0.1:${gateway.port}/${AccountName}`;
  setDefaultCACertificates([...getCACertificates(), certificate.cert]);
  await createContainers(endpoint, accountKey);
  const shared = {
    AZURE_TEST_ACCOUNT_NAME: AccountName,
    AZURE_TEST_ENDPOINT: endpoint,
    AZURE_TEST_CONTAINER: PublicContainer,
    AZURE_TEST_PRIVATE_CONTAINER: PrivateContainer,
    AZURE_TEST_PROXY_PORT: String(await freePort()),
    AZURE_TEST_STAND_IN_KEY: accountKey,
    AZURE_TEST_CERTIFICATE: certificate.cert,
    AZURE_TEST_CERTIFICATE_KEY: certificate.key,
    NODE_EXTRA_CA_CERTS: certificate.certPath,
  };
  return {
    accountKey: { ...shared, AZURE_TEST_ACCOUNT_KEY: accountKey },
    entra: {
      ...shared,
      IDENTITY_ENDPOINT: identity.url,
      IDENTITY_HEADER: IdentityHeader,
    },
    stop: () => {
      azurite.child.kill();
      for (const server of [gateway.server, identity.server]) {
        server.closeAllConnections();
        server.close();
      }
      rmSync(certificate.folder, { recursive: true, force: true });
    },
  };
}
