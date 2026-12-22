import { randomBytes } from "node:crypto";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import {
  BlobServiceClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";

import { startAzurite } from "./azurite.mts";
import { createCertificate } from "./certificate.mts";
import { startGateway } from "./gateway.mts";
import { IdentityHeader, startIdentityEndpoint } from "./identity.mts";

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
    AZURE_TEST_CERTIFICATE: certificate.certPath,
    AZURE_TEST_CERTIFICATE_KEY: certificate.keyPath,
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
    },
  };
}
