<a href="https://github.com/AntelopeJS/antelopejs"><img data-illustration src="./.github/readme/strip.svg" width="100%" alt="PROVIDER · FILE STORAGE AZURE: part of AntelopeJS, hexagonal architecture beyond your own code. A glowing button reads Star AntelopeJS."></a>

<div align="center">

# `@antelopejs/file-storage-azure`

<a href="https://www.npmjs.com/package/@antelopejs/file-storage-azure"><img data-illustration alt="npm" src="https://img.shields.io/npm/v/@antelopejs/file-storage-azure?style=for-the-badge&labelColor=000000&color=000000"></a> <a href="./LICENSE"><img data-illustration alt="License" src="https://img.shields.io/npm/l/@antelopejs/file-storage-azure?style=for-the-badge&labelColor=000000&color=000000"></a> <a href="https://discord.gg/g4pFt6eXqu"><img data-illustration alt="Discord" src="https://img.shields.io/badge/Discord-18181B?logo=discord&style=for-the-badge&color=000000"></a> <a href="https://github.com/AntelopeJS/interface-file-storage/tree/main/docs"><img data-illustration alt="Documentation" src="https://img.shields.io/badge/Docs-18181B?style=for-the-badge&color=000000"></a> <a href="https://github.com/AntelopeJS/antelopejs"><img data-illustration alt="Star AntelopeJS" src="https://img.shields.io/github/stars/AntelopeJS/antelopejs?label=Star%20AntelopeJS&style=for-the-badge&labelColor=000000&color=000000&logo=github"></a>

**The AntelopeJS file storage module for Azure Blob Storage, using signed upload and read URLs.**

[Documentation](https://github.com/AntelopeJS/interface-file-storage/tree/main/docs) · [Interfaces](#interfaces) · [All interfaces and providers](https://github.com/AntelopeJS/antelopejs#ecosystem)

</div>

The AntelopeJS file storage module for Azure Blob Storage. It uses `@azure/storage-blob`, signs in with an account key or with Microsoft Entra ID, and clients upload and read files directly from the container through signed URLs.

## Interfaces

| Interface                                                                                    | Documentation                                                                       |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [`@antelopejs/interface-file-storage`](https://github.com/AntelopeJS/interface-file-storage) | [File storage](https://github.com/AntelopeJS/interface-file-storage/tree/main/docs) |

The interface pages document uploads, reads, visibility, metadata, staging, and promotion.

## Install

```bash
ajs project modules add @antelopejs/file-storage-azure
```

The module ships no default configuration, so add a `config` block with a `default` storage before you start the project.

## Configuration

```typescript [antelope.config.ts]
import { defineConfig } from "@antelopejs/interface-core/config";

export default defineConfig({
  name: "my-project",
  modules: {
    "file-storage-azure": {
      source: {
        type: "package",
        package: "@antelopejs/file-storage-azure",
        version: "^0.1.0",
      },
      config: {
        default: {
          accountName: "<account>",
          accountKey: "<account-key>",
          container: "app-files",
          privateContainer: "app-private-files",
          publicUrl: "https://<account>.blob.core.windows.net/app-files",
          defaultVisibility: "private",
          defaultUploadExpiration: 900,
          defaultReadExpiration: 300,
        },
        storages: {
          media: {
            accountName: "<media-account>",
            container: "app-media",
            publicUrl: "https://media.example.com",
            defaultVisibility: "public",
            defaultUploadExpiration: 3600,
            defaultReadExpiration: 300,
          },
        },
      },
    },
  },
  envOverrides: {
    AZURE_STORAGE_ACCOUNT_KEY:
      "modules.file-storage-azure.config.default.accountKey",
  },
});
```

| Key                       | Description                                                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accountName`             | Name of the storage account.                                                                                                                                |
| `accountKey`              | Optional account key. Without it, the module signs in to [Microsoft Entra ID](#sign-in-without-an-account-key).                                             |
| `endpoint`                | Optional Blob endpoint, `https://<accountName>.blob.core.windows.net` by default.                                                                           |
| `container`               | Container that holds the files.                                                                                                                             |
| `privateContainer`        | Optional container for private files, so that `container` can allow public access. Without it, private files go to `container`, which must then allow none. |
| `publicUrl`               | Optional public address of `container`. A public file is read from `<publicUrl>/<resourceKey>`. Without `publicUrl`, it is read through a signed URL.       |
| `defaultVisibility`       | Visibility of a file uploaded without one, `"public"` or `"private"`.                                                                                       |
| `defaultUploadExpiration` | Lifetime of an upload URL, in seconds. At most 900 with an account key, and 604,200 with Entra ID.                                                          |
| `defaultReadExpiration`   | Lifetime of a signed read URL, in seconds, when the caller sets none. At most 604,200 with Entra ID.                                                        |
| `requestTimeout`          | Optional limit of a storage call in seconds, retries included, 30 by default. A write or a promotion gets one more second per MiB.                          |

Every key except the optional ones is required. `default` holds the main storage. `storages` adds named storages with the same keys, and the `storage` argument of the interface functions selects one. The name `default` is reserved in `storages`, and the module refuses to start with it.

### Sign in without an account key

A storage without `accountKey` signs in to Microsoft Entra ID through [`DefaultAzureCredential`](https://learn.microsoft.com/en-us/azure/developer/javascript/sdk/authentication/credential-chains#defaultazurecredential-overview), which finds a managed identity, a workload identity, or the service principal in the `AZURE_*` environment variables. The module signs URLs with a user delegation key that it requests from Azure.

Give the identity the **Storage Blob Data Contributor** role on the account. To limit it to some containers, assign that role on each container, and add the **Storage Blob Delegator** role [on the account](https://learn.microsoft.com/en-us/rest/api/storageservices/get-user-delegation-key#permissions).

## Quick start

In the module that handles uploads, add the interface:

```bash
pnpm add @antelopejs/interface-file-storage
```

```typescript
import {
  CreateReadUrl,
  CreateUploadUrl,
} from "@antelopejs/interface-file-storage";

const upload = await CreateUploadUrl(
  { filename: "avatar.png", size: 52_000, mimetype: "image/png" },
  { maxSize: 1_000_000, allowedMimetypes: ["image/png", "image/jpeg"] },
);

const read = await CreateReadUrl(upload.resourceKey);
```

The client sends the file with `PUT upload.uploadUrl` and every header of `upload.headers`, unchanged, then fetches it from `read.url`. Azure refuses an upload that lacks one of these headers, such as `x-ms-blob-type`.

## Before deploying

- An upload URL never replaces an existing file. Its signature covers an `If-None-Match: *` condition, so a client cannot drop it.
- Browser uploads need a CORS rule on the Blob service that allows the `authorization`, `content-type`, `if-none-match` and `x-ms-*` headers.
- The container of private files must allow no public access. The module checks it before the first use.
- The module creates no lifecycle rule. Add one that deletes the `__staging__/` prefix of each container.

[UPLOADS.md](UPLOADS.md) details these guarantees. It covers create-only uploads, promotion, privacy, staging expiry, CORS, metadata, and time limits. It also says how to run the tests on a real account.

## Documentation

- [File storage](https://github.com/AntelopeJS/interface-file-storage/tree/main/docs) documents the `@antelopejs/interface-file-storage` contract that this module implements.
- [Configuration](https://framework.antelopejs.com/docs/concepts/configuration) covers module sources, `config` blocks, and config variables in `antelope.config.ts`.

## Compatibility

<!-- antelopejs-docs-compat:start -->

| Package                              | Supported | Tested with |
| ------------------------------------ | --------- | ----------- |
| `@antelopejs/interface-core`         | `~0.5.1`  | `0.5.5`     |
| `@antelopejs/interface-file-storage` | `~0.2.0`  | `0.2.0`     |

<!-- antelopejs-docs-compat:end -->

`.nvmrc` names the Node.js release for development. The tests run against [Azurite](https://learn.microsoft.com/en-us/azure/storage/common/storage-use-azurite) and have not run on a real Azure account yet.

## Contributing

The tests start Azurite themselves, so they need no service and no Azure account:

```bash
pnpm install
pnpm lint
pnpm format:check
pnpm knip
pnpm test           # build, then ajs module test, once per credential
```

The tests also run the shared conformance suite of `@antelopejs/interface-file-storage`. Read the [contribution guidelines](https://github.com/AntelopeJS/.github/blob/main/CONTRIBUTING.md) before opening a pull request.

## Part of AntelopeJS

This package belongs to [AntelopeJS](https://github.com/AntelopeJS/antelopejs), the TypeScript framework where modules depend on contracts and the application chooses the provider. The open-source back office [AntelopeJS DMS](https://github.com/AntelopeJS/dms) is built on it.

<!-- antelopejs-framework-modules:start -->

| Area         | Contracts                                                                                                                                                                                                                                                                                                                                                                                                                  | Providers                                                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API          | [`interface-api`](https://github.com/AntelopeJS/interface-api) · [`interface-api-util`](https://github.com/AntelopeJS/interface-api-util) · [`interface-data-api`](https://github.com/AntelopeJS/interface-data-api)                                                                                                                                                                                                       | [`api`](https://github.com/AntelopeJS/api)                                                                                                                                                                                                          |
| Auth         | [`interface-auth`](https://github.com/AntelopeJS/interface-auth)                                                                                                                                                                                                                                                                                                                                                           | [`auth-jwt`](https://github.com/AntelopeJS/auth-jwt)                                                                                                                                                                                                |
| Database     | [`interface-database`](https://github.com/AntelopeJS/interface-database) · [`interface-database-decorators`](https://github.com/AntelopeJS/interface-database-decorators) · [`interface-database-catalog`](https://github.com/AntelopeJS/interface-database-catalog) · [`interface-mongodb`](https://github.com/AntelopeJS/interface-mongodb) · [`interface-rethinkdb`](https://github.com/AntelopeJS/interface-rethinkdb) | [`postgres`](https://github.com/AntelopeJS/postgres) · [`mysql`](https://github.com/AntelopeJS/mysql) · [`mongodb`](https://github.com/AntelopeJS/mongodb) · [`rethinkdb`](https://github.com/AntelopeJS/rethinkdb)                                 |
| Redis        | [`interface-redis`](https://github.com/AntelopeJS/interface-redis) · [`interface-redis-scheduler`](https://github.com/AntelopeJS/interface-redis-scheduler)                                                                                                                                                                                                                                                                | [`redis`](https://github.com/AntelopeJS/redis)                                                                                                                                                                                                      |
| Email        | [`interface-email`](https://github.com/AntelopeJS/interface-email)                                                                                                                                                                                                                                                                                                                                                         | [`nodemailer`](https://github.com/AntelopeJS/nodemailer) · [`brevo`](https://github.com/AntelopeJS/brevo)                                                                                                                                           |
| File storage | [`interface-file-storage`](https://github.com/AntelopeJS/interface-file-storage)                                                                                                                                                                                                                                                                                                                                           | [`file-storage-local`](https://github.com/AntelopeJS/file-storage-local) · [`file-storage-s3`](https://github.com/AntelopeJS/file-storage-s3)                                                                                                       |
| Payments     | [`interface-payment`](https://github.com/AntelopeJS/interface-payment) · [`interface-subscriptions`](https://github.com/AntelopeJS/interface-subscriptions) · [`interface-stripe`](https://github.com/AntelopeJS/interface-stripe)                                                                                                                                                                                         | [`stripe`](https://github.com/AntelopeJS/stripe) · [`mollie`](https://github.com/AntelopeJS/mollie) · [`checkout-com`](https://github.com/AntelopeJS/checkout-com) · [`payment-subscriptions`](https://github.com/AntelopeJS/payment-subscriptions) |

<!-- antelopejs-framework-modules:end -->

## License

[Apache-2.0](LICENSE)
