---
title: Custom adapter
description: Serve Beavory from a framework without a built-in adapter by extending BeavoryServerAdapter — what the handler does for you, what your bridge must do with requests, responses, streams and disconnects, and the shared lifecycle.
---

# Custom adapter

An adapter connects the Beavory routes to a web framework. Express, Fastify and Hono adapters ship with `@beavory/server`. For any other framework, extend `BeavoryServerAdapter` from the same package. You write one method, `registerHandler()`, that hands Beavory a Web `Request` and sends back the `Response` it returns. Routing, validation, authentication, errors and SSE stay in Beavory, so the adapter is only a bridge between your framework's request objects and the Web standard ones.

## Quickstart

This example uses a small Node.js app, `NodeApp`, in place of your framework. Its middleware takes a Web `Request` and returns a `Response`, or `undefined` to pass the request on. Many frameworks work this way; for the others, the `toRequest()` and `writeResponse()` functions below show the conversion from and to Node's `http` objects.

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

The adapter, in `src/server.ts`, registers one middleware that answers only Beavory paths:

```ts
import { BeavoryServerAdapter, type BeavoryRequestHandler } from "@beavory/server";
import { NodeApp } from "./node-app.js";
import beavory from "./index.js";

class NodeAppServer extends BeavoryServerAdapter<NodeApp> {
  protected registerHandler(handler: BeavoryRequestHandler): void {
    this.app.use(async (request) => {
      if (!this.accepts(new URL(request.url).pathname)) return undefined; // not a Beavory path
      return handler(request);
    });
  }
}

const PORT = 3000;

const app = new NodeApp();
const server = new NodeAppServer({ app, beavory, prefix: "/beavory" });
await server.init();
app.use(async (request) => (new URL(request.url).pathname === "/health" ? Response.json({ ok: true }) : undefined));
const listener = app.listen(PORT);

process.once("SIGTERM", async () => {
  await server.shutdown();
  await new Promise((resolve) => listener.close(resolve));
  await beavory.shutdown();
});
```

`src/index.ts` is the runtime from [Serve agents over HTTP](index.md#quickstart). Build and run it, then call it:

```sh
npm run build && node --env-file=.env dist/server.js
curl http://localhost:3000/beavory/api/agents
curl http://localhost:3000/health
```

The first `curl` answers the Agent list, the second `{"ok":true}`. Here is what happens for the first one:

1. `NodeApp` turns Node's request into a Web `Request` with the full URL, `http://localhost:3000/beavory/api/agents`.
2. The adapter's middleware runs first, because `init()` registered it before `/health`. `this.accepts("/beavory/api/agents")` is `true`, so it calls `handler`.
3. The handler strips the prefix, checks credentials if [`server.auth`](auth.md) is set, runs the route and resolves with a `Response`.
4. `writeResponse()` copies the status and headers and pipes the body to the socket.

For `/health`, `accepts()` is `false`, the middleware returns `undefined`, and `NodeApp` tries the next one.

## What the handler does for you

`BeavoryRequestHandler` is `(request: Request) => Promise<Response>`. It turns every Beavory error into a `Response`, so your bridge only has to send what it gets. For each request it:

- answers 404 for a path outside `prefix`, so a mistake in `accepts()` cannot reach another route;
- strips the prefix and matches a Beavory route, answering 404 `NotFound` in the error envelope for an unknown path under `/api`;
- answers `HEAD` on every `GET` route, with headers and no body;
- answers 415 `UnsupportedMediaType` to a `POST`, `PUT` or `PATCH` without a JSON `content-type`, before authentication;
- limits the body to 16 MiB and answers 413 `PayloadTooLarge` above that;
- checks credentials with `server.auth`, then validates the request and calls the runtime;
- answers JSON, or a streaming `text/event-stream` body for the SSE routes;
- answers every error in the [error envelope](index.md#errors), with the message hidden for 5xx errors;
- answers 503 `Disposed` after `server.shutdown()`.

## What your adapter must do

`init()` calls `registerHandler(handler)` once. Register `handler` with `this.app`, and use `this.accepts(pathname)` to pick the requests it handles: it is `true` for `prefix + "/api"`, the paths below it and `prefix + openapiPath`. Pass every other request on to the app. `this.app`, `this.beavory`, `this.prefix` and `this.openapiPath` are available in the method. `registerHandler` may be `async`, for frameworks whose registration is.

When you bridge a request and its response:

- **Keep the full URL**, including `prefix`, plus the method and headers. Keep the original `content-type` even when your framework parsed the body: Beavory decides from it whether to accept a write. Beavory strips the prefix itself. Join repeated request headers with `, `, as `toRequest()` does. Behind a proxy, build the URL from the forwarded protocol and host if your framework knows them, so auth providers see what the client used.
- **Pass the body as a stream**, or as the bytes your framework already read. Leave the body out for `GET` and `HEAD`.
- **Rebuild consumed bodies.** If a body parser in your framework already read the body, build the `Request` from the parsed value, for example `JSON.stringify(parsed)`, and drop `content-length` and `content-encoding`, which no longer match. The Express adapter does both.
- **Pass disconnects as the request's `signal`.** Abort it when the client's connection closes before the response has finished, as `toRequest()` does. A closed connection then detaches an SSE viewer at once. It does not stop or replay the run.
- **Stream the response.** SSE responses stay open for minutes or hours, so pipe the body with backpressure instead of reading it whole, and do not buffer or compress it. `pipeline()` does both, and its error on a disconnect is expected, which is why `writeResponse()` ignores it.
- **Copy the status and every header** of the `Response`, including `content-type: text/event-stream` and `cache-control: no-cache`.

The [Hono adapter source](https://github.com/beavory-ai/beavory/blob/main/packages/server/src/framework/hono.ts) is a complete example of about 20 lines, for a framework that already speaks Web `Request`. The [Express adapter source](https://github.com/beavory-ai/beavory/blob/main/packages/server/src/framework/express.ts) shows the full conversion from Node's objects, including parsed bodies.

## Initialize and shut down

Your adapter gets the same constructor options and lifecycle as the built-in ones:

- **`new NodeAppServer({ app, beavory, prefix?, openapiPath? })`** checks the options. `prefix` and `openapiPath` default to `server.prefix` and `server.openapiPath` from the `Beavory` options. An unknown option, a missing `app` or an invalid path throws `InvalidConfiguration`.
- **`await server.init()`** waits for the registered Controllers to initialize, then calls `registerHandler`. Call it before the app starts serving. Repeated calls share one initialization. A failure rejects, and the adapter is shut down and cannot be used again.
- **`await server.shutdown()`** ends Beavory SSE streams, and later Beavory requests answer 503 `Disposed`. It does not remove your middleware, close your listener or dispose the runtime. Repeated calls share one promise.

At application shutdown: `server.shutdown()`, then close your listener, then `beavory.shutdown()`, then your own database connections. Ending the SSE streams first matters: open streams keep a listener from closing.

## Test your adapter

Check the bridge with the cases that break adapters most:

| Check | Expect |
| --- | --- |
| `GET {prefix}/api/agents` | 200 and the Agent list |
| `GET {prefix}/openapi.json` | 200 and the OpenAPI document |
| A path of your app next to Beavory | Your app answers it |
| `POST .../generate` with a body parsed by your framework first | 200, not 400 `Expected JSON object` |
| `POST .../stream` | Events arrive one by one, not all at the end |
| Closing a Session's state stream during a turn | The turn goes on; `GET .../sessions/:sessionId/state` later shows it `completed` |
| Any request after `server.shutdown()` | 503 `Disposed` |

[`@beavory/client`](../client/index.md) is a convenient driver for these checks, and `MockModel` from `@beavory/core/testing` gives the Agents fixed answers without a model provider.

## Related

| Goal | Start here |
| --- | --- |
| Require credentials on the Beavory routes | [Authentication](auth.md): `server.auth` works in every adapter |
| See a built-in adapter in use | [Hono](hono.md), [Express](express.md), [Fastify](fastify.md) |
| Call the routes from an app | [Client](../client/index.md) |

See [BeavoryServerAdapter](../../reference/server.md#beavoryserveradapter) in the Server API reference.
