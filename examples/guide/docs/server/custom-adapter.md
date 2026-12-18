---
title: Custom adapter
description: Serve Tessar from a framework without a built-in adapter by extending TessarServerAdapter and bridging its requests to Web Request and Response.
---

# Custom adapter

An adapter connects the Tessar routes to a web framework. Express, Fastify and Hono adapters ship with `@tessar/server`. For any other framework, extend `TessarServerAdapter` from the same package: you write one method that hands Tessar a Web `Request` and sends back the `Response` it returns.

## Quickstart

This example uses a small Node.js app, `NodeApp`, in place of your framework. Its middleware takes a Web `Request` and returns a `Response`, or `undefined` to pass the request on. Many frameworks work this way; for the others, the `toRequest()` and `writeResponse()` functions below show the conversion.

`src/node-app.ts`:

```ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** A small app that stands in for your framework: middleware takes a Web Request and may return a Response. */
export type Middleware = (request: Request) => Promise<Response | undefined>;

export class NodeApp {
  private readonly middleware: Middleware[] = [];

  use(middleware: Middleware): void {
    this.middleware.push(middleware);
  }

  listen(port: number): Server {
    return createServer(async (req, res) => {
      const request = toRequest(req, res);
      for (const middleware of this.middleware) {
        const response = await middleware(request);
        if (response) return writeResponse(response, res);
      }
      res.writeHead(404).end();
    }).listen(port);
  }
}

function toRequest(req: IncomingMessage, res: ServerResponse): Request {
  const disconnect = new AbortController();
  res.once("close", () => { if (!res.writableFinished) disconnect.abort(); });
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method,
    headers,
    signal: disconnect.signal,
    body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
    duplex: "half",
  } as RequestInit);
}

async function writeResponse(response: Response, res: ServerResponse): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return void res.end();
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res).catch(() => {});
}
```

The adapter, in `src/server.ts`, registers one middleware that answers only Tessar paths:

```ts
import { TessarServerAdapter, type TessarRequestHandler } from "@tessar/server";
import { NodeApp } from "./node-app.js";
import tessar from "./index.js";

class NodeAppServer extends TessarServerAdapter<NodeApp> {
  protected registerHandler(handler: TessarRequestHandler): void {
    this.app.use(async (request) => {
      if (!this.accepts(new URL(request.url).pathname)) return undefined; // not a Tessar path
      return handler(request);
    });
  }
}

const PORT = 3000;

const app = new NodeApp();
const server = new NodeAppServer({ app, tessar, prefix: "/tessar" });
await server.init();
app.use(async (request) => (new URL(request.url).pathname === "/health" ? Response.json({ ok: true }) : undefined));
app.listen(PORT);
```

`src/index.ts` is the runtime from [Serve agents over HTTP](index.md#quickstart). Build and run it, then call it:

```sh
npm run build && node --env-file=.env dist/server.js
curl http://localhost:3000/tessar/api/agents
curl http://localhost:3000/health
```

## What your adapter must do

`init()` calls `registerHandler(handler)` once. Register `handler` with `this.app`, and use `this.accepts(pathname)` to pick the requests it handles: `true` for `prefix + "/api"`, the paths below it and the OpenAPI path. Pass every other request on to the app.

When you bridge a request and its response:

- **Keep the full URL**, including `prefix`, plus the method, headers and body.
- **Stream the response.** SSE responses stay open, so pipe the body with backpressure instead of reading it whole.
- **Pass disconnects as the request's `signal`.** A closed connection then detaches an SSE viewer. It does not stop or replay the run.
- **Rebuild consumed bodies.** If a body parser in your framework already read the body, build the `Request` from the parsed value, as the Express adapter does.

The handler limits bodies to 16 MiB, answers errors in Tessar's error format and answers 503 after shutdown. The [Hono adapter source](https://github.com/tessar-ai/tessar/blob/main/packages/server/src/framework/hono.ts) is a complete example of about 20 lines.

## Initialize and shut down

Your adapter gets the same constructor options and lifecycle as the built-in ones:

- **`await server.init()`** waits for the registered Controllers to initialize, then calls `registerHandler`. Call it before the app starts serving. A failure rejects, and the adapter cannot be used again.
- **`await server.shutdown()`** ends Tessar SSE streams, and later Tessar requests answer 503 `Disposed`. It does not remove your middleware, close your listener or dispose the runtime.

At application shutdown: `server.shutdown()`, then close your listener, then `tessar.shutdown()`, then your own database connections.

## Next steps

| Goal | Start here |
| --- | --- |
| Require credentials on the Tessar routes | [Authentication](auth.md): `server.auth` works in every adapter |
| See a built-in adapter in use | [Hono](hono.md), [Express](express.md) |
| Call the routes from an app | [Client](../client.md) |

See [TessarServerAdapter](../../reference/server.md#tessarserveradapter) in the Server API reference.
