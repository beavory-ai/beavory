---
title: Authentication and CORS
description: "Send a token or a cookie, and allow your web app's origin."
---

# Authentication and CORS

A browser needs two things before it can call your server: proof of who the user is, and the server's permission for its origin.

## Authenticate requests

The client sends whatever credentials you give it; the server checks them. See [Authentication](../server/auth.md) for the server side.

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({
  baseURL: "https://example.com/beavory",
  headers: { Authorization: `Bearer ${process.env.BEAVORY_TOKEN}` },
});
```

The `headers` are copied when the client is created, so they suit a token that does not change, such as a service's API key. For tokens that expire, pass a `fetch` function that sets the current token on each request:

```ts
import { BeavoryClient } from "@beavory/client";
import { getAccessToken } from "./auth.js";

const client = new BeavoryClient({
  baseURL: "https://example.com/beavory",
  fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${await getAccessToken()}`);
    return fetch(input, { ...init, headers });
  },
});
```

`getAccessToken()` is yours: it returns a cached token and refreshes it before it expires. A stream reads the token once, when it opens; the server does not check it again while the stream stays open.

For cookie-based sessions, such as [Better Auth](../server/auth.md#choose-a-provider), pass `credentials: "include"` instead. The browser then sends its cookies with every request, including to another origin if the server allows it.

## Allow browser origins (CORS)

A browser app served from one origin, such as `https://app.example.com`, may call a server on another, such as `https://api.example.com`, only if the server allows it through CORS. Beavory has no CORS option; you add it with the host's usual tools:

- **Standalone host:** register `@fastify/cors` in `server.configure`; see [Extend the server with Fastify](../server/extend-with-fastify.md#allow-browsers-on-other-origins-cors).
- **Adapters:** add the framework's CORS middleware before `init()`; see [Fastify](../server/fastify.md#allow-browsers-on-other-origins), [Express](../server/express.md#allow-browsers-on-other-origins) and [Hono](../server/hono.md#allow-browsers-on-other-origins).

Whatever the host, the server must:

- **allow your app's origin**, by name when the browser sends cookies (`credentials: "include"`), because browsers refuse `*` with credentials;
- **allow the `content-type` and `authorization` headers.** The client sends `content-type: application/json` on every write, which the server requires, so every write makes the browser send a preflight `OPTIONS` request first;
- **answer that preflight.** Beavory has no route for `OPTIONS`, so the CORS middleware must answer it.
- **expose the `beavory-stream-id` and `beavory-thread-id` headers** (`Access-Control-Expose-Headers`, the `exposedHeaders` option of most CORS middleware), or a stream's `id` and `threadId` are `null` in the browser. A graph stream does not need `beavory-run-id` exposed: the client sends the run's id itself.

Streams use `fetch`, not `EventSource`, so the same rules and headers apply to them.
