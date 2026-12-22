import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  Agent,
  createServer,
  request as forward,
  type Server,
} from "node:https";
import { text } from "node:stream/consumers";

import type { Certificate } from "./certificate.mts";
import { listen } from "./listen.mts";

const SharedKeyLifetime = 15 * 60 * 1000;
const FieldsBeforeRequestHeaders = [
  "skoid",
  "sktid",
  "skt",
  "ske",
  "sks",
  "skv",
  "saoid",
  "suoid",
  "scid",
  "skdutid",
  "sduoid",
  "sip",
  "spr",
  "sv",
  "sr",
  "snapshot",
  "ses",
];
const FieldsAfterRequestHeaders = ["", "rscc", "rscd", "rsce", "rscl", "rsct"];

export interface Gateway {
  server: Server;
  port: number;
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = new Map(Object.entries(request.headers)).get(name);
  return Array.isArray(value) ? value.join(",") : value;
}

/**
 * Tells whether a Shared Key request is too old.
 *
 * Source: "The storage services ensure that a request is no older than 15
 * minutes by the time it reaches the service. [...] When this check fails, the
 * server returns response code 403 (Forbidden)."
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-shared-key#specifying-the-date-header
 */
function isStale(request: IncomingMessage): boolean {
  if (!header(request, "authorization")?.startsWith("SharedKey ")) return false;
  const date = Date.parse(header(request, "x-ms-date") ?? "");
  return !(Date.now() - date <= SharedKeyLifetime);
}

/**
 * Builds the string to sign of a user delegation SAS, version 2026-04-06.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas#version-2026-04-06-and-later-blob-storage-and-data-lake-storage
 */
function stringToSign(url: URL, requestHeaders: string): string {
  const field = (name: string): string => url.searchParams.get(name) ?? "";
  return [
    ...["sp", "st", "se"].map(field),
    `/blob${decodeURIComponent(url.pathname)}`,
    ...FieldsBeforeRequestHeaders.map(field),
    requestHeaders,
    ...FieldsAfterRequestHeaders.map(field),
  ].join("\n");
}

/**
 * Canonicalizes the headers that `srh` names, or returns `undefined` when the
 * request lacks one.
 *
 * Source: "Every header named in `srh` must appear in the request, and the
 * canonicalized values must match those that were included when the SAS was
 * created."
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas#specify-signed-request-headers-and-query-parameters
 */
function canonicalRequestHeaders(
  request: IncomingMessage,
  names: string[],
): string | undefined {
  const values = names.map((name) => header(request, name.toLowerCase()));
  if (values.includes(undefined)) return undefined;
  return names.map((name, index) => `${name}:${values[index]}\n`).join("");
}

/**
 * Checks the `srh` headers of a user delegation SAS, which Azurite 3.38 leaves
 * out of its signature, then signs the same SAS again without them.
 */
function withoutRequestHeaders(
  request: IncomingMessage,
  url: URL,
  key: string | undefined,
): URL | undefined {
  const names = url.searchParams.get("srh")?.split(",") ?? [];
  const canonical = canonicalRequestHeaders(request, names);
  if (key === undefined || canonical === undefined) return undefined;
  const sign = (value: string): string =>
    createHmac("sha256", Buffer.from(key, "base64"))
      .update(value)
      .digest("base64");
  if (sign(stringToSign(url, canonical)) !== url.searchParams.get("sig"))
    return undefined;
  const accepted = new URL(url);
  accepted.searchParams.delete("srh");
  accepted.searchParams.set("sig", sign(stringToSign(url, "")));
  return accepted;
}

/**
 * Answers as Azure does to a request it cannot authenticate.
 *
 * @see https://learn.microsoft.com/en-us/rest/api/storageservices/common-rest-api-error-codes
 */
function refuse(request: IncomingMessage, response: ServerResponse): void {
  request.resume();
  response
    .writeHead(403, {
      "content-type": "application/xml",
      "x-ms-error-code": "AuthenticationFailed",
    })
    .end(
      '<?xml version="1.0" encoding="utf-8"?><Error><Code>AuthenticationFailed</Code><Message>Refused by the stand-in gateway.</Message></Error>',
    );
}

function xmlValue(document: string, name: string): string {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(document)?.[1] ?? "";
}

/**
 * Puts the two documented rules that Azurite does not enforce in front of it:
 * the age limit of Shared Key requests and the signed headers of a SAS.
 */
export async function startGateway(
  certificate: Certificate,
  azuritePort: number,
): Promise<Gateway> {
  const agent = new Agent({ keepAlive: true, ca: certificate.cert });
  const delegationKeys = new Map<string, string>();

  const answer = async (
    upstream: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> => {
    response.writeHead(upstream.statusCode ?? 502, upstream.headers);
    if (url.searchParams.get("comp") !== "userdelegationkey") {
      upstream.pipe(response);
      return;
    }
    const document = await text(upstream);
    delegationKeys.set(
      `${xmlValue(document, "SignedStart")}/${xmlValue(document, "SignedExpiry")}`,
      xmlValue(document, "Value"),
    );
    response.end(document);
  };

  const server = createServer(certificate, (request, response) => {
    const url = new URL(request.url ?? "/", "https://127.0.0.1");
    const key = delegationKeys.get(
      `${url.searchParams.get("skt")}/${url.searchParams.get("ske")}`,
    );
    const target = url.searchParams.has("srh")
      ? withoutRequestHeaders(request, url, key)
      : url;
    if (isStale(request) || !target) {
      refuse(request, response);
      return;
    }
    const upstream = forward(
      {
        agent,
        host: "127.0.0.1",
        port: azuritePort,
        method: request.method,
        path:
          target === url ? request.url : `${target.pathname}${target.search}`,
        headers: request.headers,
      },
      (reply) => void answer(reply, response, url),
    );
    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });
  return { server, port: await listen(server) };
}
