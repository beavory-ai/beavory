---
title: Store records
description: "Write and read your own JSON records through the server."
---

# Store records

Records hold data that is not part of a conversation, such as feedback on an answer.

## Store JSON records

Records are JSON documents that an Agent with a Controller stores next to its conversations, in named collections called namespaces, for example notes or user preferences:

```ts
const record = await agent.records.append({ namespace: "notes", data: { topic: "RAG", pinned: true } });
const page = await agent.records.list({ namespace: "notes", limit: 20 });
const saved = await agent.records.get("notes", record.id);
```

The server serves only namespaces registered with a [`defineRecord`](../storage/records.md#store-independent-records) definition (for example `new Controller({ records: [notes] })`): any other namespace answers 404, and `data` that does not match the schema answers 400 `InvalidData`. Records are append-only through the client, and the server's `scope` applies to them like to Sessions. See [`records`](../../reference/client.md#records).
