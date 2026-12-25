---
title: Record calls
description: "Keep each question and answer for a later review."
---

# Record calls

When a decision turns out wrong, you want to see what was asked and what came back.

## Store each call

Pass the typed records facade as `records` and every call writes one record with the exported `typesafeCalls` definition (namespace `typesafe.calls`); the client registers that definition itself. The definition checks the row's shape loosely: `status`, the times and `attemptCount` are checked, while `request`, `response`, `error` and `metadata` are only checked to be plain JSON objects. Their TypeScript types come from the client, not from a full schema check. Inside a plugin, that is `beavory.storage.records`. Outside a plugin, wrap the `records` of any storage backend with `createRecords`:

```ts
import { createRecords } from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";
import { TypeSafe, typesafeCalls } from "@beavory/typesafe";
import Database from "libsql";

const database = new Database("./state.db");
const backend = await createLibsqlBackend({ database });
const records = createRecords(backend.records);
const typesafe = new TypeSafe({ model: "jev-latest", records });

const scope = { userId: "user-1" };
const id = crypto.randomUUID();
await typesafe.generate(
  { state: "I was charged twice.", questions: { billing: { type: "noul", instructions: "Is this about billing?" } } },
  { id, scope, metadata: { channel: "email" } },
);
const record = await records.get(typesafeCalls, id, { scope });

await backend.close();
database.close();
```

### Output structure

```ts
// record →
// {
//   id: "…", namespace: "typesafe.calls", scope: { userId: "user-1" }, createdAt: "2026-12-18T09:01:54.233Z",
//   data: {
//     request: { model: "jev-latest", state: "I was charged twice.", questions: { billing: { … } } },
//     response: { model: "jev-2026-12", answers: { billing: { type: "noul", noul: 0.98 } },
//                 usage: { input_tokens: 31, output_tokens: 1 } },
//     status: "completed", error: null,
//     startedAt: "2026-12-18T09:01:54.229Z", endedAt: "2026-12-18T09:01:54.233Z",
//     attemptCount: 1, metadata: { channel: "email" }
//   }
// }
```

- **One record per call**, written after the call ends, with retries counted in `attemptCount`. `status` is `completed`, `failed` or `cancelled`. A failed call has `response: null` and the error in `error`, with the HTTP status, body and request ID in `error.details`.
- **Never recorded:** the API key and headers. Requests rejected locally are not sent and not recorded.
- **IDs.** `id` defaults to a new UUID. Pass your own to look the record up later; it must be unique in the namespace.
- **Reading.** `records.get(typesafeCalls, id, { scope })` returns one record, or `null` outside its scope. `records.list(typesafeCalls, { scope })` pages through them. A facade that no TypeSafe client was built with needs `records.define(typesafeCalls)` first.
- **A failed write.** If the record cannot be saved, `generate()` throws the storage error, even though TypeSafe answered. If the call and the write both fail, it throws an `AggregateError` with both. The client never calls TypeSafe again because of a storage error.

### Type and check metadata

Pass a Zod `metadataSchema` to type and check the `metadata` of every call. Install `zod` next to `@beavory/typesafe`:

```ts
import { createMemoryBackend, createRecords } from "@beavory/core";
import { TypeSafe } from "@beavory/typesafe";
import { z } from "zod";

const records = createRecords(createMemoryBackend().records);
const typesafe = new TypeSafe({
  model: "jev-latest",
  records,
  metadataSchema: z.object({
    channel: z.enum(["email", "chat"]),
    ticket: z.string().transform(Number),
  }),
});

await typesafe.generate(
  { state: "I was charged twice.", questions: { billing: { type: "noul" } } },
  { metadata: { channel: "email", ticket: "4521" } }, // recorded as { channel: "email", ticket: 4521 }
);
```

- **Types.** `metadata` is typed as the schema's input, so `{ channel: "fax" }` does not compile. It is required unless that input accepts `undefined`: a schema with an object-level `.default({ ... })` or `.optional()` keeps it optional. Without a schema it is an optional `JsonObject`.
- **Checks.** The client parses `metadata` before it sends the request, also when you leave it out, so required fields hold and defaults apply; async refinements work. Metadata that does not match throws a `BeavoryError` with code `InvalidData` and `details: { target: "metadata", issues }`, such as `["ticket: expected string"]`. Nothing is sent or recorded. A `metadataSchema` that is not a Zod schema makes the constructor throw `InvalidConfiguration`.
- **Stored value.** The record holds the schema's output, which must be a plain JSON object. An `.optional()` schema that outputs `undefined` stores no metadata; any other output fails with the issue `result: expected object`.
- **Reading.** Metadata read back with `records.get(typesafeCalls, ...)` is plain JSON (`JsonObject`), not the schema's type; parse it with the same `metadataSchema` if you need the typed output.
