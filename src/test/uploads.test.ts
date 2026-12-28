import {
  CreateReadUrl,
  CreateUploadUrl,
  FileExists,
  GetFileMetadata,
  MoveFile,
  PromoteFile,
  ReadFile,
  UploadValidationError,
  WriteFile,
} from "@antelopejs/interface-file-storage";
import { isRestError } from "@azure/storage-blob";
import assert from "node:assert/strict";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

import { construct } from "../index";
import { DefaultStorage, UsesAccountKey } from "./environment";
import {
  contentOf,
  fileRequest,
  Original,
  put,
  Replacement,
  uploadFile,
} from "./files";

const RefusedStatus = 403;
const CreatedStatus = 201;
const ConflictStatuses = [409, 412];
const ConcurrentUploads = 8;
const ExpiredAfter = 2500;

/**
 * Azure answers `AuthenticationFailed` to a signature that does not match.
 * Azurite hands an Account key signature on to its token check, whose answer is
 * `InvalidAuthenticationInfo`, and calls an expired SAS `AuthorizationFailure`.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/common-rest-api-error-codes
 */
const UnauthorizedCodes = [
  "AuthenticationFailed",
  "AuthorizationFailure",
  "InvalidAuthenticationInfo",
];

function assertUnauthorized(response: Response): void {
  const code = response.headers.get("x-ms-error-code") ?? "";
  assert.ok(UnauthorizedCodes.includes(code), `${response.status} ${code}`);
}

describe("signed uploads", () => {
  it("keeps the accepted bytes when the URL is replayed, header or no header", async () => {
    const upload = await uploadFile();
    const replay = await put(upload, Replacement);
    assert.ok(ConflictStatuses.includes(replay.status), `${replay.status}`);
    const { "If-None-Match": condition, ...unconditional } = upload.headers;
    assert.equal(condition, "*");
    const dropped = await put(upload, Replacement, unconditional);
    assertUnauthorized(dropped);
    assert.equal(await contentOf(upload.resourceKey), Original);
  });

  it("refuses an upload that lacks or changes any returned header", async () => {
    const upload = await CreateUploadUrl(
      fileRequest({ metadata: { source: "signed" } }),
    );
    const names = Object.keys(upload.headers).filter(
      (name) => name !== "Content-Length",
    );
    assert.ok(names.includes("x-ms-blob-type"));
    for (const name of names) {
      const others = Object.entries(upload.headers).filter(
        ([other]) => other !== name,
      );
      const lacking = await put(upload, Original, Object.fromEntries(others));
      assert.ok(!lacking.ok, `accepted without ${name}`);
      const changed = await put(upload, Original, {
        ...upload.headers,
        [name]: "changed",
      });
      assert.ok(!changed.ok, `accepted a changed ${name}`);
    }
    assert.equal(await FileExists(upload.resourceKey), false);
  });

  it("refuses a MIME type that would sign one more header", async () => {
    const mimetype = "text/plain\nx-ms-tags:owner=other";
    await assert.rejects(
      CreateUploadUrl(fileRequest({ mimetype })),
      UploadValidationError,
    );
  });

  it("refuses a body of another size", async () => {
    const upload = await CreateUploadUrl(fileRequest());
    const body = `${Original}, and more`;
    const response = await put(upload, body, {
      ...upload.headers,
      "Content-Length": String(body.length),
    });
    assertUnauthorized(response);
    assert.equal(await FileExists(upload.resourceKey), false);
  });

  it("accepts one of several concurrent uploads and keeps its bytes", async () => {
    const upload = await CreateUploadUrl(fileRequest());
    const bodies = Array.from({ length: ConcurrentUploads }, (_, index) =>
      String(index).repeat(Original.length),
    );
    const statuses = await Promise.all(
      bodies.map(async (body) => (await put(upload, body)).status),
    );
    const winners = bodies.filter(
      (_, index) => statuses[index] === CreatedStatus,
    );
    assert.equal(winners.length, 1, statuses.join());
    assert.equal(await contentOf(upload.resourceKey), winners[0]);
  });

  it("refuses an upload once the reported expiry has passed", async () => {
    const upload = await CreateUploadUrl(fileRequest(), undefined, "expiring");
    assert.ok(upload.expiresAt <= Date.now() + 1000);
    await sleep(ExpiredAfter);
    assertUnauthorized(await put(upload, Original));
  });
});

describe("private files", () => {
  it("cannot be read without a signature, staged or promoted", async () => {
    for (const visibility of [undefined, "private"] as const) {
      const upload = await uploadFile({
        staging: true,
        ...(visibility && { visibility }),
      });
      const promoted = async (): Promise<string> =>
        (await PromoteFile(upload.resourceKey)).resourceKey;
      for (const key of [() => upload.resourceKey, promoted]) {
        const { url, expiresAt } = await CreateReadUrl(await key());
        assert.ok(expiresAt);
        assert.equal(await (await fetch(url)).text(), Original);
        const unsigned = await fetch(url.slice(0, url.indexOf("?")));
        assert.ok(!unsigned.ok, `${unsigned.status}`);
        const forged = new URL(url);
        forged.searchParams.set("se", "2099-01-01T00:00:00Z");
        assert.equal((await fetch(forged)).status, RefusedStatus);
      }
    }
  });

  it("cannot be made public or staged by the path of an upload", async () => {
    const isRefusal = { message: /starts with a reserved prefix/ };
    for (const path of [
      "__visibility__/public",
      "/__visibility__/public/avatars/",
      "__staging__",
      "__staging__/__visibility__/public",
      "__staging__/__staging__/__visibility__/public",
    ])
      for (const staging of [false, true]) {
        const request = fileRequest({ path, staging });
        await assert.rejects(CreateUploadUrl(request), isRefusal, path);
        await assert.rejects(
          WriteFile(request, Buffer.from(Original)),
          isRefusal,
          path,
        );
      }
  });

  it("stay private under a reserved path when the upload names its visibility", async () => {
    const { resourceKey } = await uploadFile({
      path: "__visibility__/public",
      visibility: "private",
    });
    const { url, expiresAt } = await CreateReadUrl(resourceKey);
    assert.ok(expiresAt);
    assert.ok(!(await fetch(url.slice(0, url.indexOf("?")))).ok);
  });

  it("are refused by a container that allows public access", async () => {
    const isRefusal = { message: /allows public access/ };
    const request = fileRequest();
    await assert.rejects(
      CreateUploadUrl(request, undefined, "exposed"),
      isRefusal,
    );
    await assert.rejects(
      WriteFile(request, Buffer.from(Original), undefined, "exposed"),
      isRefusal,
    );
  });
});

describe("moves between a private and a public key", () => {
  const destination = "__visibility__/public/provider-tests/moved.txt";

  it("do nothing when the source does not exist", async () => {
    await MoveFile("provider-tests/absent.txt", destination);
    assert.equal(await FileExists(destination), false);
  });

  it("are refused when the source exists, and keep it", async () => {
    const { resourceKey } = await uploadFile();
    await assert.rejects(MoveFile(resourceKey, destination), {
      message: /across visibility boundaries/,
    });
    assert.equal(await contentOf(resourceKey), Original);
    assert.equal(await FileExists(destination), false);
  });
});

describe("resource keys and metadata", () => {
  it("return the names and values of an upload and of a server write unchanged", async () => {
    const filename = "Réunion d'été 100% – 雪.txt";
    const metadata = {
      "tenant-id": "é = ü & %41",
      tenantId: " spaced ",
      empty: "",
    };
    const upload = await uploadFile({ filename, metadata });
    const written = await WriteFile(
      fileRequest({ filename, metadata }),
      Buffer.from(Original),
    );
    for (const { resourceKey } of [upload, written]) {
      const stored = await GetFileMetadata(resourceKey);
      assert.equal(stored.filename, filename);
      assert.deepEqual(stored.metadata, { filename, ...metadata });
    }
  });

  it("cannot name a blob outside the container", async () => {
    for (const key of ["../other/file.txt", "folder/./file.txt"])
      await assert.rejects(ReadFile(key), { message: /relative segment/ });
    await assert.rejects(CreateUploadUrl(fileRequest({ path: "../other" })), {
      message: /relative segment/,
    });
  });

  it("read back when they hold characters that a URL reserves", async () => {
    const { resourceKey } = await uploadFile({
      path: "a b/c#d?e%20f/é",
      visibility: "public",
    });
    assert.equal((await CreateReadUrl(resourceKey)).expiresAt, undefined);
    assert.equal(await contentOf(resourceKey), Original);
    assert.equal(await text((await ReadFile(resourceKey)).body), Original);
  });
});

describe("configuration", () => {
  it("reports a container that does not exist instead of a missing file", async () => {
    const key = "file.txt";
    const isMissingContainer = (error: unknown): boolean =>
      isRestError(error) &&
      error.response?.headers.get("x-ms-error-code") === "ContainerNotFound";
    const calls = {
      FileExists: () => FileExists(key, "containerless"),
      GetFileMetadata: () => GetFileMetadata(key, "containerless"),
      ReadFile: () => ReadFile(key, "containerless"),
      MoveFile: () => MoveFile(key, "moved.txt", "containerless"),
      PromoteFile: () => PromoteFile(`__staging__/${key}`, "containerless"),
    };
    for (const [name, call] of Object.entries(calls))
      await assert.rejects(call, isMissingContainer, name);
  });

  it("refuses a storage name that the configuration does not hold", async () => {
    for (const name of ["missing", "constructor", "__proto__"])
      await assert.rejects(FileExists("file.txt", name), {
        message: `Storage '${name}' not found in configuration`,
      });
  });

  it("refuses a named storage called default", async () => {
    await assert.rejects(
      construct({
        default: DefaultStorage,
        storages: { default: DefaultStorage },
      }),
      { message: /reserved/ },
    );
  });

  it("refuses an upload lifetime that the credential cannot sign", async () => {
    const maximum = UsesAccountKey ? 900 : 7 * 24 * 60 * 60 - 600;
    await assert.rejects(
      construct({
        default: { ...DefaultStorage, defaultUploadExpiration: maximum + 1 },
      }),
      { message: new RegExp(`between 1 and ${maximum} seconds`) },
    );
  });
});
