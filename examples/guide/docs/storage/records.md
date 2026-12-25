---
title: Records
description: "Store your own JSON documents next to the conversations."
---

# Records

Audit entries, classifier decisions and usage reports are not part of a conversation. Store them as records in the same database.

## Store independent records

Some data has nothing to do with a conversation's position: an audit log entry, a classifier's input and decision, a usage report. Store it as an **independent record**: an append-only JSON document in a namespace, tagged with a scope, in the same database. Records are not part of checkpoints, so they do not rewind, fork or disappear with a Thread.

Each namespace is described by a definition with a Zod schema. Register it with the Controller, or from a plugin with `beavory.storage.records.define()`, then pass the definition to every call:

```ts
import { z } from "zod";
import { Controller, defineRecord, stream, type Plugin, type Scope } from "@beavory/core";

export const answerAudit = defineRecord({
  namespace: "answer-audit",
  schema: z.object({
    threadId: z.string().nullable(),
    status: z.string(),
    reason: z.string().nullable().default(null),
  }),
});

export const answerAuditPlugin: Plugin = {
  id: "answer-audit",
  setup(beavory) {
    beavory.storage.records.define(answerAudit); // or new Controller({ ..., records: [answerAudit] })
    beavory.hook(stream.end, async event => {
      await beavory.storage.records.append(answerAudit, {
        scope: (event.scope ?? {}) as Scope, // the Thread's scope, such as { userId: "u1" }
        data: { threadId: event.threadId ?? null, status: event.payload.status, reason: event.payload.reason },
      });
    });
  },
};

// Later, for one user, from a plugin:
// await beavory.storage.records.list(answerAudit, { scope: { userId: "u1" } })
// → items like { id, namespace: "answer-audit", scope: { userId: "u1" }, data: { threadId: "t", status: "completed", reason: null }, createdAt }
```

A process that stops right after an answer's last checkpoint never sends its `stream.end`, so that answer has no audit record. If every answer needs one, put `event.streamId` in `data`, and after a restart compare the records with the stored Streams; see [Recover after a crash](../sessions/recovery.md#recover-an-answer).

- `define(definition)` registers a namespace. Several plugins may define the same definition; the namespace stays registered while any of them is attached. Another schema for a registered namespace throws `RegistrationConflict`, and so does using a definition that is not registered. `new Controller({ records: [...] })` registers definitions that every plugin and the [HTTP server](../server/index.md) can use.
- `append(definition, { data, scope?, id? })` parses `data` with the schema and stores the parsed value (with defaults filled in), which must be JSON. It returns the record with `id` and `createdAt`, and `data` typed by the schema's output. Records are never updated; an `id` already used in the namespace throws `RegistrationConflict`.
- `get(definition, id, { scope })` returns one record, or `null` when it is missing or outside `scope`.
- `list(definition, { scope, limit, cursor })` pages through a namespace, oldest first, 50 per page by default. Omitting `scope` lists every scope, so pass the caller's scope.
- **Validation.** Data that does not match the schema throws `InvalidData` with `details.target: "record"` and `details.namespace`, and nothing is stored. Reads parse every stored row too, so a row written by an older schema or straight through the backend fails `get` and `list` with `InvalidData` naming `details.namespace` and `details.id`; the row itself is left as it was. A record schema must therefore accept its own output: `.trim()` and `.default()` are fine, a transform that changes the type is not and throws `InvalidConfiguration` on `append`.
- Before the Controller is ready, `append`, `get` and `list` throw `ControllerNotReady`. Define records in `setup` and use them from hooks that run after `initialize()`, such as `ready`, execution hooks or your own code.

Outside a Controller, for example in a batch job, wrap a backend's untyped record port: `createRecords(backend.records)` returns the same `define`, `append`, `get` and `list`. The backend port itself (`backend.records`) takes a namespace string and JSON data with no schema. [Storage](../../integrations/storage.md#store-independent-records) shows a complete example. For job queues, claims or indexed queries, a plugin should own its own tables instead.
