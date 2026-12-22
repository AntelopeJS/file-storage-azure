import assert from "node:assert/strict";

import type { StorageConfig } from "../storages";

const TestExpiration = 600;
const ShortExpiration = 1;
const variables = new Map(Object.entries(process.env));

function required(name: string): string {
  const value = variables.get(name);
  assert.ok(value, `Set ${name}, or run the tests with pnpm test`);
  return value;
}

export const AccountName = required("AZURE_TEST_ACCOUNT_NAME");
const accountKey = variables.get("AZURE_TEST_ACCOUNT_KEY");

export const Endpoint = new URL(
  variables.get("AZURE_TEST_ENDPOINT") ??
    `https://${AccountName}.blob.core.windows.net`,
);
export const PublicContainer = required("AZURE_TEST_CONTAINER");
export const PrivateContainer = required("AZURE_TEST_PRIVATE_CONTAINER");
export const UsesAccountKey = accountKey !== undefined;

/** Set when the tests run on the local stand-in and not on an Azure account. */
export const StandInKey = variables.get("AZURE_TEST_STAND_IN_KEY");
/** Seconds that a call through the proxy may take. */
export const ProxiedTimeout = 1;

export const DefaultStorage: StorageConfig = {
  accountName: AccountName,
  endpoint: Endpoint.href.replace(/\/$/, ""),
  container: PublicContainer,
  privateContainer: PrivateContainer,
  publicUrl: `${Endpoint.href.replace(/\/$/, "")}/${PublicContainer}`,
  defaultVisibility: "private",
  defaultUploadExpiration: TestExpiration,
  defaultReadExpiration: TestExpiration,
};
if (accountKey !== undefined) DefaultStorage.accountKey = accountKey;

const expiring = {
  ...DefaultStorage,
  defaultUploadExpiration: ShortExpiration,
};
const exposed = { ...DefaultStorage, privateContainer: PublicContainer };

/** Where the tests put a proxy between the module and the stand-in. */
export interface ProxySettings {
  port: number;
  cert: string;
  key: string;
}

export const Proxy: ProxySettings | undefined =
  StandInKey === undefined
    ? undefined
    : {
        port: Number(required("AZURE_TEST_PROXY_PORT")),
        cert: required("AZURE_TEST_CERTIFICATE"),
        key: required("AZURE_TEST_CERTIFICATE_KEY"),
      };

const proxied = {
  ...DefaultStorage,
  endpoint: `https://127.0.0.1:${Proxy?.port}${Endpoint.pathname}`,
  requestTimeout: ProxiedTimeout,
};

export const NamedStorages = Proxy
  ? { expiring, exposed, proxied, unanswered: proxied }
  : { expiring, exposed };
