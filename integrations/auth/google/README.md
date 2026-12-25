# @beavory/auth-google

Verifies Google Bearer ID tokens using Google's JWKS, issuer, audience and expiry. This does not implement OAuth login.

Install this package alongside `@beavory/core`, `@beavory/server`, `zod` and their required peers.

```ts
import { GoogleAuth } from "@beavory/auth-google";

const provider = new GoogleAuth({ clientId: process.env.GOOGLE_CLIENT_ID! });
// Configure: new Beavory({ server: { auth: { provider } } })
```

`clientId` also takes an array, so one provider accepts ID tokens issued to any of your OAuth
clients, for example `clientId: [webClientId, iosClientId]`. Every client ID must be a nonempty
trimmed string: an empty or padded value can never match a token's audience, so the constructor
throws `InvalidConfiguration`. Trim values you read from the environment.

Without `claimsSchema` the user is the verified claims, typed `GoogleUser`. With it, the claims are
parsed after the signature, issuer, audience and expiry checks: the user is the schema's output,
and `Beavory` infers it for `authorize` and `scope`. Claims that fail the schema authenticate as
`null`, so the server answers 401 without echoing any claim value.

```ts
import { z } from "zod";
import { GoogleAuth } from "@beavory/auth-google";

const claimsSchema = z.object({ sub: z.string(), email: z.email(), email_verified: z.literal(true) });
const provider = new GoogleAuth({ clientId: process.env.GOOGLE_CLIENT_ID!, claimsSchema });
// scope: (user) => ({ email: user.email })
```

Login, token issuance/refresh, user storage and custom route protection remain
developer-owned. See the [server authentication guide](../../../examples/guide/docs/server/auth.md).
