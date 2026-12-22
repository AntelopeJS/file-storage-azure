import { createServer, type Server } from "node:http";

import { listen } from "./listen.mts";

const TokenLifetime = 3600;
const MillisecondsPerSecond = 1000;
const TenantId = "00000000-0000-4000-8000-000000000001";
const PrincipalId = "00000000-0000-4000-8000-000000000002";
const StorageAudience = "https://storage.azure.com";

export const IdentityHeader = "stand-in";

export interface IdentityEndpoint {
  server: Server;
  url: string;
}

function encode(part: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(part)).toString("base64url");
}

function accessToken(issuedAt: number): string {
  const claims = {
    aud: StorageAudience,
    iss: `https://sts.windows.net/${TenantId}/`,
    iat: issuedAt,
    nbf: issuedAt,
    exp: issuedAt + TokenLifetime,
    oid: PrincipalId,
    tid: TenantId,
    ver: "1.0",
  };
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.unsigned`;
}

/**
 * Models the managed identity endpoint of App Service, which
 * `DefaultAzureCredential` finds through `IDENTITY_ENDPOINT` and
 * `IDENTITY_HEADER`. Azurite reads a token's claims and not its signature.
 *
 * @see https://learn.microsoft.com/en-us/azure/app-service/overview-managed-identity#rest-endpoint-reference
 */
export async function startIdentityEndpoint(): Promise<IdentityEndpoint> {
  const server = createServer((request, response) => {
    if (request.headers["x-identity-header"] !== IdentityHeader) {
      response.writeHead(401).end();
      return;
    }
    const issuedAt = Math.floor(Date.now() / MillisecondsPerSecond);
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: accessToken(issuedAt),
        expires_on: String(issuedAt + TokenLifetime),
        resource: StorageAudience,
        token_type: "Bearer",
        client_id: PrincipalId,
      }),
    );
  });
  return { server, url: `http://127.0.0.1:${await listen(server)}/msi/token` };
}
