---
title: Authentication
description: Require credentials on the Beavory routes with an AuthProvider, decide who may do what with authorize, keep each user's data apart with scope, write your own provider, and know what server.auth does not cover.
---

# Authentication

Without authentication, every Beavory route is open to anyone who can reach the server. Set `server.auth` to require credentials on all of them. Three parts work together: a **provider** turns each request into a user or rejects it, an optional **`authorize`** callback decides whether that user may make the request, and an optional **`scope`** keeps each user's Sessions, Threads, records and graph runs apart from everyone else's. Beavory ships the contract, the checks and providers for common credentials. Issuing tokens, login, refresh and the policy of who may use what stay in your application.

## Quickstart

Install the JWT provider:

```npm
npm install @beavory/auth-jwt
```

Add it to the runtime in `src/index.ts`, from [Serve agents over HTTP](index.md#quickstart):

```ts
import { Beavory } from "@beavory/server";
import { JwtAuth } from "@beavory/auth-jwt";
import { assistant } from "./agents/assistant.js";

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({
        secret: process.env.JWT_SECRET!,
        issuer: "my-application",
        audience: "beavory",
      }),
      scope: (user) => ({ userId: user.sub }),
    },
  },
});
```

`JwtAuth` verifies tokens; your application issues them, usually when a user logs in. To try the server, issue one with [`jose`](https://github.com/panva/jose), the library `JwtAuth` uses, in `src/token.ts`:

```ts
import { SignJWT } from "jose";

const TOKEN_LIFETIME = "1h";

const token = await new SignJWT({ role: "editor" })
  .setProtectedHeader({ alg: "HS256" })
  .setSubject("user-17")
  .setIssuer("my-application")
  .setAudience("beavory")
  .setExpirationTime(TOKEN_LIFETIME)
  .sign(new TextEncoder().encode(process.env.JWT_SECRET!));

console.log(token);
```

Set `JWT_SECRET` in `.env` to a random string of at least 32 bytes, start the server, then call it with and without a token:

```sh
TOKEN=$(node --env-file=.env dist/token.js)
curl -i http://127.0.0.1:4117/api/agents
curl -i http://127.0.0.1:4117/api/agents -H "Authorization: Bearer $TOKEN"
```

The first call answers 401 with the error envelope and code `Unauthorized`. The second answers 200 with the Agent list. Every Session, Thread or run this caller creates is tagged with `{ userId: "user-17" }`, and the caller sees only data with that tag.

- Clients send `Authorization: Bearer <token>`. With [`@beavory/client`](../client/index.md#authenticate-requests), pass it in `headers`.
- `JwtAuth` accepts HS256 tokens with `sub` and `exp` claims, and checks `issuer` and `audience` when you set them. A secret under 32 bytes throws `InvalidConfiguration` when you create the provider.
- The user is the token's claims, typed `JwtUser`: `sub` and `exp` are typed, other claims are `unknown`. To check and type the rest, pass a [`claimsSchema`](#validate-and-type-the-claims).
- `server.auth` works the same on the standalone host and in every adapter.

## How a request is checked

For every Beavory route, after your own hooks and middleware and before the route runs, the server:

1. **Calls `provider.authenticate(request)`.** `null` answers 401 `Unauthorized`. A value that is not a plain object answers 500 `InvalidAuthResult`.
2. **Calls `authorize({ user, request })`**, if you set it. `false` answers 403 `Forbidden`. A value that is not a boolean answers 500 `InvalidAuthResult`.
3. **Calls `scope(user)`**, if you set it, and adds the result to everything the request reads or creates. A result that is not an object of strings, numbers and booleans answers 500 `InvalidAuthResult`.

Then the route runs. Some details matter when you write a provider or a policy:

- **The request is a copy.** Reading its body in the provider does not consume the route's body.
- **Its URL has no prefix.** With `prefix: "/beavory"`, `new URL(request.url).pathname` is `/api/agents`, not `/beavory/api/agents`, so a policy does not depend on where Beavory is mounted.
- **`authorize` sees one spelling of each path.** A caller can write `/api/agents/r%65viewer` for `/api/agents/reviewer`, and both reach the same Agent. `authorize` always gets the second. IDs are written as `encodeURIComponent` writes them, so an Agent `billing/eu` is `/api/agents/billing%2Feu`. An ID that is only `.` or `..` cannot be written in a URL and answers 400. A provider gets the URL as it was sent.
- **Errors fail closed.** A provider or callback that throws, for example because a key endpoint is unreachable, answers 500 with the generic message and logs the error. The request never runs unauthenticated.
- **The checks run on every request**, including each SSE request when it opens. Cache expensive lookups in your provider yourself.

## Choose a provider

| Package | Provider | Checks | User it returns |
| --- | --- | --- | --- |
| `@beavory/auth-api-key` | `new ApiKeyAuth({ key, identity })` | One bearer API key, compared in constant time | The `identity` object you passed |
| `@beavory/auth-jwt` | `new JwtAuth({ secret, issuer?, audience?, claimsSchema? })` | HS256 JWTs you issue | The token's claims, or the output of `claimsSchema` |
| `@beavory/auth-google` | `new GoogleAuth({ clientId, claimsSchema? })` | Google ID tokens for your OAuth client | The token's claims, or the output of `claimsSchema` |
| `@beavory/auth-clerk` | `new ClerkAuth({ issuer, authorizedParties?, claimsSchema? })` | Clerk session tokens | The token's claims, or the output of `claimsSchema` |
| `@beavory/auth-better-auth` | `new BetterAuth({ auth })` | Sessions of your Better Auth instance, from its cookies or headers | Better Auth's session object |

- **Use `ApiKeyAuth` for service-to-service calls**, where one other service calls yours with a shared key. The `identity` you pass becomes the user, for example `{ id: "billing-service" }`. The key must be at least 32 UTF-8 bytes of header-safe characters without whitespace, or the constructor throws `InvalidConfiguration`. Generate one with `openssl rand -hex 32`.
- **Use `JwtAuth`** when your application already issues tokens, or can. `issuer` and `audience` each take a string or an array of strings; a token passes when its claim matches one of them. An empty or padded value, such as `" app "`, can never match, so it throws `InvalidConfiguration`, as does a padded `GoogleAuth` client ID or API key.
- **Use `GoogleAuth` or `ClerkAuth`** when users sign in with them. Give `GoogleAuth` an array of client IDs, such as `clientId: [webClientId, iosClientId]`, to accept ID tokens issued to any of your OAuth clients. Both fetch the provider's public keys. If the keys cannot be fetched, the request answers 500, not 401: the token may be valid, and Beavory cannot tell.
- **Use `BetterAuth`** when your app runs [Better Auth](https://www.better-auth.com). It asks your instance for the session, so cookie-based browser apps work without bearer tokens. Use `scope: (session) => ({ userId: session.user.id })`.

None of these adds login routes or issues tokens. Each has a page under Integrations, for example [JWT](../../integrations/auth-jwt.md). For any other credential, [write your own provider](#write-your-own-provider).

## Validate and type the claims

`JwtAuth`, `GoogleAuth` and `ClerkAuth` take an optional `claimsSchema`, a Zod schema for the token's claims. The user is the schema's output, and `Beavory` infers it, so `authorize` and `scope` receive it typed:

```ts
import { z } from "zod";
import { Beavory } from "@beavory/server";
import { JwtAuth } from "@beavory/auth-jwt";
import { assistant } from "./agents/assistant.js";

const claimsSchema = z
  .object({ sub: z.string(), role: z.enum(["viewer", "editor"]) })
  .transform((claims) => ({ id: claims.sub, editor: claims.role === "editor" }));

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET!, claimsSchema }),
      authorize: ({ user, request }) => request.method === "GET" || user.editor,
      scope: (user) => ({ userId: user.id }),
    },
  },
});
```

- **The schema runs last.** The provider first checks the signature, expiry, issuer, audience and its own required claims, then parses the claims. A token that fails those checks never reaches the schema.
- **Claims that fail answer 401 `Unauthorized`**, the same as a bad signature. Neither the response nor the server log carries the claim values or the schema's issues, so a client cannot learn what the schema expects.
- **The output is the user.** A transform, like the role mapping above, reaches `authorize` and `scope` as its result. `z.object` drops the claims it does not name; use `z.looseObject` to keep them.
- **Async checks work.** The claims are parsed with `safeParseAsync`, so an async `refine`, for example against a revocation list, can reject a token. A schema that throws, instead of failing, answers 500.
- **The output must be a plain object.** A schema such as `z.string()` does not compile, and an output such as a `Date` or a class instance answers 500 `InvalidAuthResult`. A `claimsSchema` that is not a Zod schema throws `InvalidConfiguration` when you create the provider.
- **Without a schema** the user is all the verified claims, typed `JwtUser`, `GoogleUser` or `ClerkUser`.

## Decide who may do what

`authorize` receives the user and the request, and returns `true` to let it through:

```ts
import { Beavory } from "@beavory/server";
import { JwtAuth } from "@beavory/auth-jwt";
import { assistant } from "./agents/assistant.js";

const EDITOR_ROLE = "editor";
const READ_METHODS = new Set(["GET", "HEAD"]);

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET! }),
      authorize: ({ user, request }) => READ_METHODS.has(request.method) || user.role === EDITOR_ROLE,
      scope: (user) => ({ userId: user.sub }),
    },
  },
});
```

Every caller with a valid token may read, and only editors may run the Agent or send input. A viewer who sends `POST /api/agents/assistant/generate` gets 403 `Forbidden`.

The policy is entirely yours; Beavory has no roles or permissions of its own. Base it on anything in the user and the request: the method, the path, a header. For example, to keep an Agent for staff only:

```ts
import { Beavory } from "@beavory/server";
import { JwtAuth } from "@beavory/auth-jwt";
import { assistant } from "./agents/assistant.js";
import { reviewer } from "./agents/reviewer.js";

const STAFF_ONLY_PATH = "/api/agents/reviewer";

export default new Beavory({
  agents: [assistant, reviewer],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET! }),
      authorize: ({ user, request }) => {
        const path = new URL(request.url).pathname;
        const staffOnly = path === STAFF_ONLY_PATH || path.startsWith(STAFF_ONLY_PATH + "/");
        return !staffOnly || user.staff === true;
      },
    },
  },
});
```

- `authorize` may be `async`, for a lookup in your database.
- `GET /api/agents` still lists every Agent to every caller. Listing is one request, and `authorize` allows or denies it as a whole; hide an Agent from some users by serving it from a separate runtime instead.
- A denied request answers 403 before the route runs, so nothing is created or charged.

## Keep each user's data apart

Without `scope`, every authenticated user shares the runtime's data: anyone with a valid token can list, read and continue anyone's Sessions. `scope` maps the user to a set of fields, such as `{ userId: "user-17" }`, that the server adds to every operation of that user:

- **What the user creates is tagged.** Sessions, Threads, records, direct Agent runs and graph runs carry the scope, and it is stored with them.
- **Reads match the tag.** Lists return only matching items, filtered before the page is cut, so a page is never short because of other users' data. A single Session, Thread, record or run of another user answers 404 `NotFound`, the same as one that does not exist, so a caller cannot probe for other users' IDs.
- **Clients can narrow it, not change it.** A client may pass its own `scope` to add fields, for example `{ projectId: "p1" }` to file a Session under a project, to list one project's Sessions, or, with the `?scope` query of the HTTP Session reads, to read a Session only if it is in that project. The server merges it with the user's scope. A field that conflicts with the user's scope, such as another `userId`, answers 403 `Forbidden`.

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({
  baseURL: "http://127.0.0.1:4117",
  headers: { Authorization: `Bearer ${process.env.BEAVORY_TOKEN}` },
});
const agent = client.getAgent("assistant");

const session = await agent.sessions.create({ scope: { projectId: "p1" } });
console.log((await session.info()).scope); // → { projectId: "p1", userId: "user-17" }

const mine = await agent.sessions.list({ scope: { projectId: "p1" } }); // this user's Sessions in p1 only
```

Scope values are strings, numbers or booleans; a client that sends a nested object gets 400 `InvalidConfiguration`. A scope changes what is stored, so decide its fields before real users create data: data created without a `userId` field does not match a scope that requires one, and is invisible to every user afterwards. Scope is the same mechanism a [Controller](../controller.md#users-and-processes) uses when you call it directly; `server.auth` sets it from the user instead of trusting the caller.

## Write your own provider

A provider is any object with `authenticate(request)`. Return the user as an object, or `null` when credentials are missing or invalid:

```ts
import { Beavory, type AuthProvider } from "@beavory/server";
import { assistant } from "./agents/assistant.js";
import { findSession } from "./sessions-db.js";

type User = { id: string; role: string };

const SESSION_COOKIE = "sid";

class CookieAuth implements AuthProvider<User> {
  async authenticate(request: Request): Promise<User | null> {
    const cookies = request.headers.get("cookie") ?? "";
    const sid = cookies.split(/;\s*/).find((pair) => pair.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
    if (!sid) return null;
    const session = await findSession(sid); // your session store
    return session ? { id: session.userId, role: session.role } : null;
  }
}

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new CookieAuth(),
      authorize: ({ user }) => user.role !== "suspended",
      scope: (user) => ({ userId: user.id }),
    },
  },
});
```

- **The `User` type flows** from the provider into `authorize` and `scope`, so `user.role` and `user.id` are typed. `Beavory` infers it; write no type argument. `User` must be an object type: `AuthProvider<string>` does not compile.
- **Return `null` for bad credentials, throw for failures.** `null` answers 401, which tells the client to log in again. Throwing answers 500, which tells it to retry later. Return `null` for an expired or malformed token; throw when your session store is down.
- **Return an object.** A string or a number answers 500 `InvalidAuthResult`. Wrap an ID as `{ id }`.
- **Cookies need CORS with credentials** when the browser app runs on another origin; see [Client: allow browser origins](../client/index.md#allow-browser-origins-cors).

The same provider can protect your own routes; see [Protect your routes](extend-with-fastify.md#protect-your-routes).

## Who may turn plugins off

A plugin can be what approves a refund or writes your audit log, and detaching it changes the Agent for every user. So with `server.auth`, `POST /api/agents/:agentId/plugins/:pluginId/detach` and `/attach` answer 403 `Forbidden`. To allow them, for example to use the switches of the [playground](../playground.md) on a shared server, set `managePlugins` and let only your administrators through:

```ts
import { z } from "zod";
import { Beavory } from "@beavory/server";
import { JwtAuth } from "@beavory/auth-jwt";
import { support } from "./controllers/support.js";

const PLUGIN_CHANGE = /\/plugins\/[^/]+\/(attach|detach)$/;

new Beavory({
  controllers: [support],
  server: {
    managePlugins: true,
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET!, claimsSchema: z.object({ sub: z.string(), admin: z.boolean().default(false) }) }),
      authorize: ({ user, request }) => user.admin || !PLUGIN_CHANGE.test(new URL(request.url).pathname),
    },
  },
});
```

Without `server.auth` the routes are open, like all others. A detached plugin comes back when the server restarts, and each server process has its own set.

## What `server.auth` does not cover

- **Your own routes and the OpenAPI document.** `server.auth` checks the Beavory routes only. Protect your routes yourself; see [Protect your routes](extend-with-fastify.md#protect-your-routes). In an adapter, your app's middleware covers them.
- **Open streams.** An SSE request is checked when it opens. A token that expires while the stream stays open does not close it. A client that reconnects is checked again.
- **Code in your process.** Calls you make to an Agent, a Controller or a graph from your own code are not checked: they are you. Pass the user's `scope` yourself, as the [Fastify example](extend-with-fastify.md#protect-your-routes) does.
- **Login, tokens and refresh.** Issuing, refreshing and revoking credentials stay in your application or your identity provider.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 401 | `Unauthorized` | The provider returned `null`: no credentials, invalid ones, or claims that fail `claimsSchema` |
| 403 | `Forbidden` | `authorize` returned `false`, or the client's `scope` conflicts with the user's |
| 404 | `NotFound` | The resource exists but belongs to another scope |
| 500 | `InvalidAuthResult` | The provider, `authorize` or `scope` returned a value of the wrong type |
| 500 | the error's own code, such as `Error` | The provider or a callback threw; with `exposeErrors: false` the message is replaced with `Runtime request failed` |

A provider, `authorize` or `scope` that is not a function, or an unknown field in `server.auth`, throws `InvalidConfiguration` from `new Beavory()`.

## Related

| Goal | Start here |
| --- | --- |
| Send tokens or cookies from an app | [Client](../client/index.md#authenticate-requests) |
| Protect your own routes, add login or webhook routes | [Extend the server with Fastify](extend-with-fastify.md#protect-your-routes) |
| Understand scopes in storage | [Serve many users](../controller.md#users-and-processes) |

See [Authentication](../../reference/server.md#authentication) in the Server API reference for each step the server takes and its error codes.
