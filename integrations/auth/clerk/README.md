# @beavory/auth-clerk

Verifies Clerk Bearer session tokens using the HTTPS issuer's JWKS. Rejects pending sessions; authorizedParties restricts azp when configured.

Install this package alongside `@beavory/core`, `@beavory/server`, `zod` and their required peers.

```ts
import { ClerkAuth } from "@beavory/auth-clerk";

const provider = new ClerkAuth({ issuer: process.env.CLERK_ISSUER!, authorizedParties: ["https://app.example.com"] });
// Configure: new Beavory({ server: { auth: { provider } } })
```

Without `claimsSchema` the user is the verified claims, typed `ClerkUser`. With it, the claims are
parsed after the signature, issuer, session and authorized-party checks: the user is the schema's
output, and `Beavory` infers it for `authorize` and `scope`. Claims that fail the schema
authenticate as `null`, so the server answers 401 without echoing any claim value.

```ts
import { z } from "zod";
import { ClerkAuth } from "@beavory/auth-clerk";

const claimsSchema = z.object({ sub: z.string(), org_role: z.enum(["org:admin", "org:member"]) });
const provider = new ClerkAuth({ issuer: process.env.CLERK_ISSUER!, claimsSchema });
// authorize: ({ user }) => user.org_role === "org:admin"
```

Login, token issuance/refresh, user storage and custom route protection remain
developer-owned. See the [server authentication guide](../../../examples/guide/docs/server/auth.md).
