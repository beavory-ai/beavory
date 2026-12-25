# @beavory/auth-jwt

Verifies HS256 Bearer JWTs. Requires a secret of at least 32 UTF-8 bytes and sub/exp claims; checks issuer and audience when configured. Each takes a string or an array of strings, and a token passes when its claim matches one of them. Every value must be a nonempty trimmed string: an empty or padded value, such as `" app "`, can never match a claim, so the constructor throws `InvalidConfiguration`. Trim values you read from the environment.

Install this package alongside `@beavory/core`, `@beavory/server`, `zod` and their required peers.

```ts
import { JwtAuth } from "@beavory/auth-jwt";

const provider = new JwtAuth({ secret: process.env.JWT_SECRET!, issuer: "app", audience: "beavory" });
// Configure: new Beavory({ server: { auth: { provider } } })
```

Without `claimsSchema` the user is the verified claims, typed `JwtUser`. With it, the claims are
parsed after the signature, expiry, issuer and audience checks: the user is the schema's output,
and `Beavory` infers it for `authorize` and `scope`. Claims that fail the schema authenticate as
`null`, so the server answers 401 without echoing any claim value.

```ts
import { z } from "zod";
import { JwtAuth } from "@beavory/auth-jwt";

const claimsSchema = z.object({ sub: z.string(), role: z.enum(["viewer", "editor"]) });
const provider = new JwtAuth({ secret: process.env.JWT_SECRET!, claimsSchema });
// authorize: ({ user }) => user.role === "editor"
```

Login, token issuance/refresh, user storage and custom route protection remain
developer-owned. See the [server authentication guide](../../../examples/guide/docs/server/auth.md).
