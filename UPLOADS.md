# Upload, promotion and privacy guarantees

This page explains what the module guarantees on Azure Blob Storage, what your account must provide, and how the tests check it.

## An upload URL creates one file and never replaces it

`CreateUploadUrl` allocates a UUID key and signs a `Put Blob` request that carries `If-None-Match: *`. Azure stores the first complete upload. It answers a replay, or the loser of two concurrent uploads, with `409 BlobAlreadyExists` or `412`, and keeps the stored bytes.

The client must send every header of `upload.headers`, unchanged. The signature covers each of them, so Azure refuses an upload that drops `If-None-Match`, declares another size, or changes a metadata value. The two credentials reach this guarantee in different ways.

| Credential                      | How the headers are signed                                                                                                                                                                                                                        | Longest upload lifetime |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Account key                     | A [Shared Key](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-shared-key) `Authorization` header over the exact request. A SAS made from an account key signs no request header, so a client could drop the condition. | 900 seconds             |
| Entra ID, with a delegation key | A [user delegation SAS](https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas#specify-signed-request-headers-and-query-parameters) that names every header in `srh`, from service version 2026-04-06.             | 7 days minus 10 minutes |

Azure refuses a Shared Key request 15 minutes after its `x-ms-date`, which sets the 900 second limit. For a shorter lifetime, the module signs an earlier date. The module refuses to start with a longer `defaultUploadExpiration`.

The `Authorization` header authorizes that one request. It does not reveal the account key.

After a lost answer, a `409` or `412` does not prove that the intended upload succeeded. Check the file through your own upload record.

The guarantee lasts while the file exists. Once a file is deleted, expired, or promoted out of staging, an upload URL that is still valid can create it again. Keep the record of a cancelled upload until its URL expires.

### What an Entra ID upload URL can still do

A SAS grants the write permission on one blob, not one operation. A client that holds an Entra ID upload URL can also upload the file as [blocks](https://learn.microsoft.com/en-us/rest/api/storageservices/put-block-list). It must still send the signed headers, `If-None-Match` included, so it cannot replace a file. But the signed `Content-Length` then counts one request, not the file. `PromoteFile` therefore refuses a staged file whose size differs from the size its upload declared. A file that was not staged gets no such check, so read its size with `GetFileMetadata` when the size matters. An account key upload has no such gap, because its signature covers the operation.

## Server writes and promotions do not replace a file either

`WriteFile` sends one create-only `Put Blob`. `PromoteFile` sends one create-only [`Put Blob From URL`](https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob-from-url), so Azure copies the bytes itself and stores them together with the properties and the metadata. The copy names the `ETag` of the staged file, so it fails when that file changes meanwhile. One request copies up to 5,000 MiB.

Both store an origin in the file's metadata, and both read the file back when a request fails:

- When the stored origin matches, the write happened and only its answer was lost. The call succeeds.
- When the origin differs, another writer holds the key. The call throws `FileConflictError`.
- When there is no file, the call throws the original error.

The origin of a promotion is a digest of the container, the staged key and the final key. A retry of a completed promotion succeeds, even once the staged file is gone. `PromoteFile` deletes the staged file only after it verified the final one.

An upload URL signs its own origin, so a client cannot forge the origin of a promotion. The digest is not a secret: anyone who can write to the account can write it. `MoveFile` replaces its destination, as the interface specifies.

## Private files stay in a container without public access

A file is private when its upload asks for `visibility: "private"`, or when it sets no visibility and `defaultVisibility` is `"private"`. Private files go to `privateContainer`, or to `container` when you set no `privateContainer`.

The module records visibility and staging in the resource key, under the `__visibility__/` and `__staging__/` prefixes. It refuses an upload that sets no visibility when its `path` starts with one of them, so a path cannot make a file public.

Before it first uses that container, the module reads its [public access level](https://learn.microsoft.com/en-us/rest/api/storageservices/get-container-properties). When the container allows public access, every call on a private file fails. The module checks once per storage and per process, so keep public access off afterwards. It never changes an access level.

## Expire staged files with a lifecycle rule

The module creates no lifecycle rule, because Azure can only write an account's [lifecycle policy](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-overview) as a whole, with your other rules in it. Add a rule that deletes staged files. Each prefix starts with a container name:

```json
{
  "rules": [
    {
      "name": "expire-staged-files",
      "enabled": true,
      "type": "Lifecycle",
      "definition": {
        "filters": {
          "blobTypes": ["blockBlob"],
          "prefixMatch": [
            "app-files/__staging__/",
            "app-private-files/__staging__/"
          ]
        },
        "actions": {
          "baseBlob": { "delete": { "daysAfterCreationGreaterThan": 1 } }
        }
      }
    }
  ]
}
```

A new rule can take 24 hours to start.

## Allow browser uploads through CORS

CORS is off by default on the Blob service. A browser that uploads needs a [rule](https://learn.microsoft.com/en-us/rest/api/storageservices/cross-origin-resource-sharing--cors--support-for-the-azure-storage-services) with your origin, the `PUT` method, and these allowed headers:

```text
authorization,content-type,if-none-match,x-ms-*
```

`x-ms-*` covers the blob type, the content type, the date, the version and the metadata. Only account key uploads send `authorization`. The browser sets `Content-Length` itself, so leave that header out of the request that your code builds.

## Metadata keeps its names and values

Azure accepts only C# identifiers as metadata names, and HTTP ignores their case. The module stores all of a file's metadata in one form-encoded header, `x-ms-meta-antelope_metadata`, so `tenant-id`, `tenantId` and a Unicode filename read back unchanged. For a blob that another tool wrote, `GetFileMetadata` returns the blob's own metadata.

## Every call ends in a bounded time

`requestTimeout` limits each storage call to 30 seconds by default, retries included. The Azure client retries a failed call within that time. A write or a promotion gets one more second per MiB.

`ReadFile` streams the file and holds only a few chunks in memory. It fails when Azure sends nothing for `requestTimeout`. The time your code spends on a chunk does not count, so a slow reader is safe.

The Azure client keeps connections open and reuses them. The module sets no limit on their number.

## How the tests check this

`pnpm test` starts a local stand-in and runs the suite twice, once per credential. The suite includes the conformance suite of `@antelopejs/interface-file-storage`.

The stand-in is [Azurite](https://learn.microsoft.com/en-us/azure/storage/common/storage-use-azurite), Microsoft's emulator, with small additions for what it lacks. Each addition models a documented behaviour:

| Behaviour                                                                 | Modelled in                     | Source                                                                                                                                                                      |
| ------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Shared Key request older than 15 minutes gets `403`                     | `scripts/stand-in/gateway.mts`  | [Specifying the date header](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-shared-key#specifying-the-date-header)                               |
| Headers named in `srh` must be present with the signed values             | `scripts/stand-in/gateway.mts`  | [Specify signed request headers](https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas#specify-signed-request-headers-and-query-parameters) |
| A refused signature answers `403 AuthenticationFailed`                    | `scripts/stand-in/gateway.mts`  | [Common REST API error codes](https://learn.microsoft.com/en-us/rest/api/storageservices/common-rest-api-error-codes)                                                       |
| A managed identity endpoint hands out tokens for `DefaultAzureCredential` | `scripts/stand-in/identity.mts` | [App Service managed identities](https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity#rest-endpoint-reference)                                     |
| An overloaded service answers `503 ServerBusy`                            | `src/test/faults.test.ts`       | [Common REST API error codes](https://learn.microsoft.com/en-us/rest/api/storageservices/common-rest-api-error-codes)                                                       |

A stand-in is not Azure. The suite has not run on a real account yet.

## Run the suite on a real account

Use a disposable account. The tests leave files behind, and one of them transfers a 128 MiB file.

1. Create the account and its two containers:

   ```bash
   az storage account create --name <account> --resource-group <group> \
     --sku Standard_LRS --allow-blob-public-access true
   az storage container create --account-name <account> --name app-files --public-access blob
   az storage container create --account-name <account> --name app-private-files
   ```

2. Name them to the tests:

   ```bash
   export AZURE_TEST_ACCOUNT_NAME=<account>
   export AZURE_TEST_CONTAINER=app-files
   export AZURE_TEST_PRIVATE_CONTAINER=app-private-files
   ```

3. Run the suite with the account key:

   ```bash
   AZURE_TEST_ACCOUNT_KEY=<account-key> pnpm test
   ```

4. Sign in with an identity that has the **Storage Blob Data Contributor** role on the account, then run the suite without the key:

   ```bash
   az login
   pnpm test
   ```

5. Delete the account.

These runs skip the tests that break the traffic, which need the stand-in's proxy: races, lost answers, connection counts and time limits. Set `AZURE_TEST_ENDPOINT` when the account is outside the public Azure cloud.

`pnpm run benchmark` measures the choices behind the module: the official client against plain `fetch`, connection reuse, the number of calls in flight, and the copy inside the storage against a copy through the server. It runs on the stand-in, whose timings are not those of Azure. To run it on an account, set the variables of step 2, `AZURE_TEST_ACCOUNT_KEY` and `AZURE_TEST_ENDPOINT`.
