import fastify, { type FastifyHttpOptions, type FastifyInstance } from "fastify";
import type { Server as HttpServer } from "node:http";
import { FASTIFY_PRE_CLOSE_HOOK, MAX_PARAM_LENGTH, registerFastifyApi } from "../http/fastify.js";
import { DEFAULT_OPENAPI_PATH, validateServerPaths } from "../http/paths.js";
import { MAX_REQUEST_BODY_BYTES } from "../http/protocol.js";
import { SseTransport } from "../http/sse.js";
import { runtimeFor } from "../runtime/context.js";
import type { Tessar } from "../tessar.js";

export interface SelfHost {
  url: string;
  shutdown(): Promise<void>;
}

/** Serves `tessar` on its own Fastify app; `Tessar.listen()` loads this lazily, so adapter users never load Fastify. */
export async function startSelfHost(tessar: Tessar<any, any, any, any>, port: number, hostname: string): Promise<SelfHost> {
  const { prefix = "", openapiPath = DEFAULT_OPENAPI_PATH, configure, fastifyOptions } = tessar.server;
  const transport = new SseTransport();
  let app: FastifyInstance | undefined;
  let disposal: Promise<void> | undefined;
  const shutdown = () => disposal ??= (async () => {
    transport.close();
    const results = await Promise.allSettled([app?.close(), tessar.shutdown()]);
    const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Server cleanup failed");
  })();
  try {
    validateServerPaths(prefix, openapiPath);
    await runtimeFor(tessar).ready();
    // The host uses the same instance methods across Fastify's HTTP, HTTPS and HTTP/2 overloads.
    const options = fastifyOptions as FastifyHttpOptions<HttpServer> | undefined;
    app = fastify({ ...options, routerOptions: { maxParamLength: MAX_PARAM_LENGTH, ...options?.routerOptions } });
    app.addHook(FASTIFY_PRE_CLOSE_HOOK, async () => { transport.close(); });
    const bodyLimit = fastifyOptions?.bodyLimit ?? MAX_REQUEST_BODY_BYTES;
    app.register(async scope => {
      await configure?.(scope);
      scope.register(async api => { registerFastifyApi(api, tessar, openapiPath, transport, bodyLimit); });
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
