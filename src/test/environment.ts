import assert from "node:assert/strict";

import type { StorageConfig } from "../storages";

const TestExpiration = 600;

const variables = new Map(Object.entries(process.env));

function required(name: string): string {
  const value = variables.get(name);
  assert.ok(value, `Set ${name}, or run the tests with pnpm test`);
  return value;
}

const accountName = required("AZURE_TEST_ACCOUNT_NAME");
const accountKey = process.env.AZURE_TEST_ACCOUNT_KEY;

export const Endpoint =
  process.env.AZURE_TEST_ENDPOINT ??
  `https://${accountName}.blob.core.windows.net`;
export const PublicContainer = required("AZURE_TEST_CONTAINER");
export const PrivateContainer = required("AZURE_TEST_PRIVATE_CONTAINER");
export const PublicUrl = `${Endpoint}/${PublicContainer}`;
export const UsesAccountKey = accountKey !== undefined;

const credentials: Pick<StorageConfig, "accountName" | "accountKey"> = {
  accountName,
};
if (accountKey !== undefined) credentials.accountKey = accountKey;

export const DefaultStorage: StorageConfig = {
  ...credentials,
  endpoint: Endpoint,
  container: PublicContainer,
  privateContainer: PrivateContainer,
  publicUrl: PublicUrl,
  defaultVisibility: "private",
  defaultUploadExpiration: TestExpiration,
  defaultReadExpiration: TestExpiration,
};
