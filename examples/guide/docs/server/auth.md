---
title: Authentication
description: Require credentials on the Tessar routes with an AuthProvider, decide who may do what with authorize, and keep each user's data apart with scope.
---

# Authentication

Without authentication, every Tessar route is open to anyone who can reach the server. Set `server.auth` to require credentials: a provider checks each request, and two optional callbacks decide what the caller may do and which data they see. Tessar checks credentials; issuing tokens, login and refresh stay in your application.

## Quickstart

Install the JWT provider:

```sh
npm install @tessar/auth-jwt
```

Add it to the runtime in `src/index.ts`, from [Serve agents over HTTP](index.md#quickstart):

```ts
import { Tessar } from "@tessar/server";
import { JwtAuth } from "@tessar/auth-jwt";
import { assistant } from "./agents/assistant.js";

export default new Tessar({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({
        secret: process.env.JWT_SECRET!,
        issuer: "my-application",
        audience: "tessar",
      }),
    },
  },
});
```

Start the server and call it with and without a token:

```sh
curl -i http://127.0.0.1:4117/api/agents
curl -i http://127.0.0.1:4117/api/agents -H "Authorization: Bearer $TOKEN"
```

The first call answers 401. The second answers 200 with the Agent list.

- Clients send `Authorization: Bearer <token>`. With [`@tessar/client`](../client.md#authenticate-requests), pass it in `headers`.
- `JwtAuth` accepts HS256 tokens with `sub` and `exp` claims. The secret must be at least 32 bytes. `issuer` and `audience` are checked when you set them.
- `server.auth` works the same on the standalone host and in every adapter.

## Choose a provider

| Package | Provider | Checks |
| --- | --- | --- |
| `@tessar/auth-api-key` | `new ApiKeyAuth({ key, identity: { id: "service" } })` | One bearer API key, for service-to-service calls |
| `@tessar/auth-jwt` | `new JwtAuth({ secret, issuer?, audience? })` | HS256 JWTs you issue |
| `@tessar/auth-google` | `new GoogleAuth({ clientId })` | Google ID tokens |
| `@tessar/auth-clerk` | `new ClerkAuth({ issuer, authorizedParties? })` | Clerk session tokens |
| `@tessar/auth-better-auth` | `new BetterAuthProvider({ auth })` | Sessions of your Better Auth instance |

These only verify credentials; none of them adds login routes. Each package has a README under `integrations/auth/`, for example [`@tessar/auth-jwt`](../../../../integrations/auth/jwt/README.md).

## Decide who may do what

`authorize` and `scope` take the user the provider returned:

```ts
const EDITOR_ROLE = "editor";

export default new Tessar({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET! }),
      authorize: ({ user, request }) => request.method === "GET" || user.role === EDITOR_ROLE,
      scope: (user) => ({ userId: user.sub }),
    },
  },
});
```

- **`authorize`** returns `true` or `false`. A request without valid credentials answers 401; a denied request answers 403. Which caller may use which Agent is your policy: write it here.
- **`scope`** tags everything the user creates, such as Sessions, Threads and graph runs, with fields such as `userId`, and limits reads to matching data. Another user's data answers 404. A client may narrow the scope but not override it.
- **Without `scope`**, every authenticated user shares the runtime's data.

For Better Auth, use `scope: (session) => ({ userId: session.user.id })`.

## Write your own provider

A provider is any object with `authenticate(request)`. Return the user, or `null` for missing or invalid credentials:

```ts
import { Tessar, type AuthProvider } from "@tessar/server";
import { assistant } from "./agents/assistant.js";

type User = { id: string; role: string };

class CookieAuth implements AuthProvider<User> {
  authenticate(request: Request): Promise<User | null> {
    return verifySessionCookie(request.headers.get("cookie")); // your implementation
  }
}

export default new Tessar<User>({
  agents: [assistant],
  server: {
    auth: {
      provider: new CookieAuth(),
      scope: (user) => ({ userId: user.id }),
    },
  },
});
```

The `User` type flows into `authorize` and `scope`. The request is a copy, so reading its body does not affect the route.

## What `server.auth` does not cover

- **Your own routes and the OpenAPI document.** Protect them yourself; see [Protect your routes](extend-with-fastify.md#protect-your-routes). In an adapter, your app's middleware runs before Tessar's check.
- **Open streams.** An SSE request is checked when it opens. The token is not checked again while the stream stays open.
- **Provider failures fail closed.** If a provider throws, for example because a key endpoint is unreachable, or returns something invalid, the request answers 500.

## Next steps

| Goal | Start here |
| --- | --- |
| Send tokens or cookies from an app | [Client](../client.md#authenticate-requests) |
| Add login or webhook routes | [Extend the server with Fastify](extend-with-fastify.md) |
| Understand scopes in storage | [Sessions and threads](../sessions-and-threads.md) |

See [Authentication](../../reference/server.md#authentication) in the Server API reference for each step the server takes and its error codes.
