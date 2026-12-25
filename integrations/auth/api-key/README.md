# @beavory/auth-api-key

Keys must be at least 32 UTF-8 bytes and fit in a Fetch Authorization header without whitespace;
shorter or malformed keys throw `InvalidConfiguration` at construction. Generate one with
`openssl rand -hex 32`.

Verifies an Authorization Bearer API key with a constant-time comparison of SHA-256 digests, so neither the key nor its length leaks through timing. A match returns the `identity` object you passed, as given.

Install this package alongside `@beavory/core`, `@beavory/server` and their required peers.

```ts
import { ApiKeyAuth } from "@beavory/auth-api-key";

const provider = new ApiKeyAuth({ key: process.env.BEAVORY_API_KEY!, identity: { id: "service" } });
// Configure: new Beavory({ server: { auth: { provider } } })
```

Login, token issuance/refresh, user storage and custom route protection remain
developer-owned. See the [server authentication guide](../../../examples/guide/docs/server/auth.md).
