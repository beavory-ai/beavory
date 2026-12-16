---
title: Custom adapter
description: Connect another framework by extending TessarServerAdapter, and the options and lifecycle every adapter shares.
---

# Custom adapter

Express, Fastify and Hono adapters ship with `@tessar/server`. For another framework, extend the base class from the root export; no separate package is needed.

## The interface

```ts
import { TessarServerAdapter, type TessarRequestHandler } from "@tessar/server";

class CustomServer extends TessarServerAdapter<MyApp> {
  protected registerHandler(handler: TessarRequestHandler): void {
    // Register with this.app, converting its requests to standard Web Request
    // and writing the returned Response, including streamed bodies.
  }
}
```

| Member | Role |
| --- | --- |
| `registerHandler(handler)` | Abstract. Register one handler with `this.app`. `handler(request: Request)` returns a `Response`. May be async. |
| `accepts(pathname)` | Protected. `true` for Tessar paths under `prefix`. Pass every other request on to the application. |
| `this.app` | The application instance given to the constructor. |

When bridging a request and response:

- Preserve URL, method, headers, body and cancellation, then the response status, headers, streaming and backpressure.
- If a body parser already consumed the body, rebuild it from the parsed value. The Express adapter handles both parsed and raw bodies.
- A client disconnect detaches an SSE viewer; it does not abort or replay the execution.

The [Hono adapter](https://github.com/tessar-ai/tessar/blob/main/packages/server/src/framework/hono.ts) is a short complete example.

## Options and lifecycle

Every adapter, built-in or custom, takes the same options:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `app` | your app | required | The framework application. |
| `tessar` | `Tessar` | required | The runtime from [Export a runtime](index.md#export-a-runtime). |
| `prefix` | `string` | `server.prefix`, else `""` | Mount path. With `"/tessar"`, Agents are at `/tessar/api/agents`. |
| `openapiPath` | `string` | `server.openapiPath`, else `"/openapi.json"` | OpenAPI document path below `prefix`. Must be outside `/api`. |

Paths start with `/` and have no query, fragment or trailing slash.

- `await server.init()` registers the routes after the runtime initializes. Call it before the app starts serving. Repeated calls share one initialization; a failure rejects.
- Adapters never listen or change `process.exitCode`. The application owns its listener, port and middleware order. [`server.auth`](auth.md) from the `Tessar` options also protects the mounted routes; your own middleware can run before it.
- `await server.shutdown()` ends Tessar SSE and makes later requests answer 503. It does not remove middleware, close your listener or dispose the runtime, and a shut-down adapter cannot be initialized again.

At application shutdown, in this order:

1. `await server.shutdown()`
2. Close your listener.
3. `await tessar.shutdown()`
4. Close your own database clients.
