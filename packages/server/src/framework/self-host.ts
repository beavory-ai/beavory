import fastify, { type FastifyHttpOptions, type FastifyInstance } from "fastify";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Socket } from "node:net";
import { Server as TlsServer } from "node:tls";
import { FASTIFY_PRE_CLOSE_HOOK, MAX_PARAM_LENGTH, registerFastifyApi } from "../http/fastify.js";
import { DEFAULT_OPENAPI_PATH, validateServerPaths } from "../http/paths.js";
import { MAX_REQUEST_BODY_BYTES } from "../http/protocol.js";
import { SseTransport } from "../http/sse.js";
import { runtimeFor } from "../runtime/context.js";
import type { Beavory } from "../beavory.js";

export interface SelfHost {
  url: string;
  shutdown(): Promise<void>;
}

/** Serves `beavory` on its own Fastify app; `Beavory.listen()` loads this lazily, so adapter users never load Fastify. */
export async function startSelfHost(beavory: Beavory, port: number, hostname: string): Promise<SelfHost> {
  const { prefix = "", openapiPath = DEFAULT_OPENAPI_PATH, configure, fastifyOptions } = beavory.server;
  const transport = new SseTransport(runtimeFor(beavory).errors);
  // Node's `server.close()` waits for these until their headers time out; browsers and `fetch` open some ahead of time.
  const unused = new Set<Socket>();
  let app: FastifyInstance | undefined;
  let disposal: Promise<void> | undefined;
  const shutdown = () => disposal ??= (async () => {
    transport.close();
    const closing = app?.close();
    for (const socket of unused) socket.destroy();
    const results = await Promise.allSettled([closing, beavory.shutdown()]);
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Server cleanup failed");
  })();
  try {
    validateServerPaths(prefix, openapiPath);
    await runtimeFor(beavory).ready();
    // The host uses the same instance methods across Fastify's HTTP, HTTPS and HTTP/2 overloads.
    const options = fastifyOptions as FastifyHttpOptions<HttpServer> | undefined;
    app = fastify({ ...options, routerOptions: { maxParamLength: MAX_PARAM_LENGTH, ...options?.routerOptions } });
    // Fastify closes HTTP/2 sessions itself.
    if (!(fastifyOptions && "http2" in fastifyOptions && fastifyOptions.http2)) {
      app.server.on(app.server instanceof TlsServer ? "secureConnection" : "connection", (socket: Socket) => {
        if (disposal) { socket.destroy(); return; }
        unused.add(socket);
        socket.once("close", () => unused.delete(socket));
      });
      app.server.on("request", (request: IncomingMessage) => { unused.delete(request.socket); });
    }
    app.addHook(FASTIFY_PRE_CLOSE_HOOK, async () => { transport.close(); });
    const bodyLimit = fastifyOptions?.bodyLimit ?? MAX_REQUEST_BODY_BYTES;
    app.register(async scope => {
      await configure?.(scope);
      scope.register(async api => { registerFastifyApi(api, beavory, openapiPath, transport, bodyLimit); });
    }, { prefix });
    const url = await app.listen({ host: hostname, port });
    return { url, shutdown };
  } catch (error) {
    // Close only what this call opened: the runtime stays usable, so listen() can run again.
    transport.close();
    await app?.close().catch(cleanup => console.error(cleanup));
    throw error;
  }
}
