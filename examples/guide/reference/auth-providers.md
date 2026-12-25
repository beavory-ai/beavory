---
title: Auth providers
description: ApiKeyAuth, JwtAuth, ClerkAuth, GoogleAuth and BetterAuth for the Beavory server.
---

# Auth providers

Each package has one class that implements [`AuthProvider`](server.md#authprovider). Pass an instance as `server.auth.provider`. Decide what a user may do with `authorize` and `scope`; see [AuthOptions](server.md#authoptions).

## Usage example

```ts
import { JwtAuth } from "@beavory/auth-jwt";
import { Beavory } from "@beavory/server";

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET! }),
      scope: user => ({ userId: user.sub }),
    },
  },
});
```

All but `BetterAuth` read `Authorization: Bearer <token>`. A missing or rejected credential answers 401. Constructors throw `InvalidConfiguration` for bad or unknown options.

## new ApiKeyAuth()

```ts
import { ApiKeyAuth } from "@beavory/auth-api-key";

new ApiKeyAuth(options: { key: string; identity: User })
```

One shared key. `key` needs at least 32 bytes without spaces; `identity` is the user of every request that sends it.

## new JwtAuth()

```ts
import { JwtAuth } from "@beavory/auth-jwt";

new JwtAuth(options: JwtAuthOptions)
```

Tokens you sign with HS256. They must have `sub` and `exp`.

| `JwtAuthOptions` field | Type | Description |
| --- | --- | --- |
| `secret` (required) | `string` | The signing secret, at least 32 bytes. |
| `issuer`, `audience` | `string \| readonly string[]` | Accepted `iss` and `aud` values. Not checked when left out. |
| `claimsSchema` | Zod schema | Parses the verified claims. The user is its output; claims that fail it answer 401. |

## new ClerkAuth()

```ts
import { ClerkAuth } from "@beavory/auth-clerk";

new ClerkAuth(options: ClerkAuthOptions)
```

Clerk session tokens, checked with Clerk's public keys.

| `ClerkAuthOptions` field | Type | Description |
| --- | --- | --- |
| `issuer` (required) | `string` | Your Clerk instance's HTTPS origin. |
| `authorizedParties` | `readonly string[]` | Accepted `azp` values, the origins of your front ends. Not checked when left out. |
| `fetch` | `typeof fetch` | Used to download the keys. |
| `claimsSchema` | Zod schema | As for `JwtAuth`. |

## new GoogleAuth()

```ts
import { GoogleAuth } from "@beavory/auth-google";

new GoogleAuth(options: GoogleAuthOptions)
```

Google ID tokens, checked with Google's public keys.

| `GoogleAuthOptions` field | Type | Description |
| --- | --- | --- |
| `clientId` (required) | `string \| readonly string[]` | Your OAuth client IDs, matched against `aud`. |
| `fetch` | `typeof fetch` | Used to download the keys. |
| `claimsSchema` | Zod schema | As for `JwtAuth`. |

## new BetterAuth()

```ts
import { BetterAuth } from "@beavory/auth-better-auth";

new BetterAuth(options: { auth: BetterAuthInstance })
```

Asks your Better Auth instance for the session of the request's headers, so its cookies work. The user is what `auth.api.getSession()` returns.

## authenticate()

```ts
authenticate(request: Request): Promise<User | null>
```

The one method of every class above. The server calls it for each request to a built-in route.

## Related

- [Authentication](../docs/server/auth.md)
- [Server API](server.md#authentication)
