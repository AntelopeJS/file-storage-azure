import { once } from "node:events";
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from "node:http";
import { Agent, createServer, request as send } from "node:https";
import { buffer } from "node:stream/consumers";

import { Endpoint, Proxy, type ProxySettings } from "./environment";

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface Exchange {
  method: string;
  url: URL;
  response: ServerResponse;
  /** Sends the request to the storage and returns its answer. */
  forward: () => Promise<Reply>;
}

/** Answers a request itself, or returns the reply to send. */
type Handler = (exchange: Exchange) => Promise<Reply | undefined>;

const passThrough: Handler = (exchange) => exchange.forward();

/** Sits between the module and the storage, to break or observe their traffic. */
export class FaultProxy {
  readonly requests: string[] = [];
  connections = 0;
  private handler = passThrough;
  private readonly agent = new Agent({ keepAlive: true });
  private readonly server;

  constructor(private readonly settings: ProxySettings) {
    this.server = createServer(settings, (request, response) => {
      this.serve(request, response).catch(() => response.destroy());
    });
    this.server.on("secureConnection", () => this.connections++);
  }

  async start(): Promise<void> {
    this.server.listen(this.settings.port, "127.0.0.1");
    await once(this.server, "listening");
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
    this.agent.destroy();
  }

  /** Drops open connections, counters and the current handler. */
  reset(): void {
    this.handler = passThrough;
    this.requests.length = 0;
    this.server.closeAllConnections();
    this.connections = 0;
  }

  intercept(handler: Handler): void {
    this.handler = handler;
  }

  private async serve(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const body = await buffer(request);
    const method = request.method ?? "";
    const url = new URL(request.url ?? "/", Endpoint);
    this.requests.push(`${method} ${url.searchParams.get("comp") ?? "blob"}`);
    const reply = await this.handler({
      method,
      url,
      response,
      forward: () => this.forward(request, body),
    });
    if (reply) response.writeHead(reply.status, reply.headers).end(reply.body);
  }

  private forward(request: IncomingMessage, body: Buffer): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const upstream = send(
        {
          agent: this.agent,
          host: Endpoint.hostname,
          port: Endpoint.port,
          method: request.method,
          path: request.url,
          headers: request.headers,
        },
        (answer) => {
          const { statusCode: status = 0, headers } = answer;
          buffer(answer).then(
            (content) => resolve({ status, headers, body: content }),
            reject,
          );
        },
      );
      upstream.on("error", reject).end(body);
    });
  }
}

/** Declares tests that break the traffic, which only the local stand-in allows. */
export function describeWithProxy(
  title: string,
  define: (proxy: FaultProxy) => void,
): void {
  if (!Proxy) {
    it.skip(`${title} (needs the local stand-in)`);
    return;
  }
  const proxy = new FaultProxy(Proxy);
  describe(title, () => {
    before(() => proxy.start());
    beforeEach(() => proxy.reset());
    after(() => proxy.stop());
    define(proxy);
  });
}
