---
title: Authenticate server requests
description: Protect the built-in Tessar HTTP routes with an AuthProvider, authorize and scope callbacks, or your own middleware.
---

# Authenticate server requests

Goal: require credentials on a self-hosted Tessar server and tie data to the caller.

Prerequisites: a server from [Serve agents over HTTP](server.md).

Authentication is optional. Without `server.auth` the built-in routes are open. Which callers may use which Agent is your policy: Tessar gives you hooks to express it, not a role system.

## 1. Install a provider

```sh
npm install @tessar/auth-jwt
```

## 2. Configure `server.auth`

`assistant` is the Agent exported from `src/agents/assistant.ts`, as in [Serve agents over HTTP](server.md#2-export-a-runtime).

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
      authorize: ({ user, request }) =>
        request.method === "GET" || user.role === "editor",
      scope: user => ({ userId: user.sub }),
    },
  },
});
```

Clients send `Authorization: Bearer <token>`. `JwtAuth` needs HS256, a secret of at least 32 UTF-8 bytes, and `sub` and `exp` claims. Issuer and audience are checked when set. You own token issuance, login and refresh.

`authorize` and `scope` are optional:

- `authorize` returns a boolean. A missing identity answers 401, a denied request 403. Provider failures, such as an unreachable JWKS endpoint for `GoogleAuth` or `ClerkAuth`, and invalid results fail closed with 500.
- `scope` adds server-owned fields to runtime operations. Clients may narrow a scope but cannot override it. Lists filter before pagination, and another scope's resources answer 404. Without `scope`, authenticated users share the runtime's data.

Authentication is checked when an SSE request opens. It does not revalidate the token while the stream stays open.

## 3. Check it works

```sh
curl -i http://127.0.0.1:4117/api/agents
curl -i http://127.0.0.1:4117/api/agents -H "Authorization: Bearer $TOKEN"
```

The first call returns 401. The second returns the agent list.

## Other providers

| Package | Class and options | Credential |
| --- | --- | --- |
| `@tessar/auth-api-key` | `new ApiKeyAuth({ key, identity: { id: "service" } })` | Bearer API key using Fetch header characters without whitespace |
| `@tessar/auth-jwt` | `new JwtAuth({ secret, issuer?, audience? })` | HS256 JWT |
| `@tessar/auth-google` | `new GoogleAuth({ clientId })` | Google ID token |
| `@tessar/auth-clerk` | `new ClerkAuth({ issuer, authorizedParties? })` | Clerk session token |
| `@tessar/auth-better-auth` | `new BetterAuthProvider({ auth })` | Your Better Auth instance |

These verify credentials only; none starts a login flow or registers login routes. For Better Auth, use `scope: session => ({ userId: session.user.id })`.

## Write your own provider

Return the user, or `null` for missing or invalid credentials:

```ts
import type { AuthProvider } from "@tessar/server";

type User = { id: string; role: string };
class ApplicationAuth implements AuthProvider<User> {
  async authenticate(request: Request): Promise<User | null> {
    return verifyApplicationCredential(request); // your implementation
  }
}
```

The user type flows into `authorize` and `scope`.

## Custom routes and existing apps

`server.auth` protects only the built-in runtime routes. Custom routes (even under `/api`) and the OpenAPI document stay yours. Add login or callback handlers with native Fastify routes inside `server.configure(app)`. There is no public-route list. When Tessar is mounted in an existing Fastify, Express or Hono app, the host application authenticates the mounted routes with its own middleware.

## Next steps

- Send tokens from [the client](client.md) with `headers` or `credentials`.
- Each integration has a README under `integrations/auth/`, for example [`@tessar/auth-jwt`](../../../integrations/auth/jwt/README.md).
