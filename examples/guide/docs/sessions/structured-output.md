---
title: Structured output
description: "Get typed JSON from one message of a conversation."
---

# Structured output

One message can ask for data while the rest of the conversation stays text. Pass a Zod schema with that message.

## Ask for data in one message

Pass `outputSchema` as an option of `followUp()`. The answer to that message is JSON that matches the schema; the messages before and after it are not affected:

```ts
import { stream } from "@beavory/core";
import { z } from "zod";

const ticket = z.object({
  category: z.enum(["delivery", "payment", "other"]),
  orderId: z.string().nullable(),
});

await session.followUp("Hi, order 42 still hasn't arrived.");

const receipt = await session.followUp("Sort this conversation into a ticket.", { outputSchema: ticket });
const off = session.subscribe(stream.end, event => {
  if (event.streamId !== receipt.streamId) return;
  off();
  if (event.payload.status !== "completed") return;
  const data = ticket.parse(event.payload.output);
  console.log(data.category, data.orderId); // "delivery" "42"
});
```

- **The model reads the whole conversation**, so it can fill in what was said several messages ago.
- **`output` is already checked** when the status is `"completed"`. It is `null` for every other status. `ticket.parse()` here only gives the value its type, because one subscriber sees the answers to all messages.
- **An answer that doesn't match** is repaired once by default, and then fails with `InvalidData`. See [When the answer does not match](../agents/structured-output.md#when-the-answer-does-not-match).
- **The JSON answer is part of the history**, like any other answer.

## Show the object while it is written

`session.state.get().output` holds the JSON received so far. Fields appear as the model writes them, so check for missing ones:

```ts
import { stateChanged } from "@beavory/core";

session.subscribe(stateChanged, event => {
  const { status, output } = event.payload.state;
  console.log(status, output); // "running" { category: "delivery" }
});
```

Only the final value is checked against the schema.

## After a pause or a crash

Beavory does not store your Zod schema. Pass the same `outputSchema` again when you continue that answer:

```ts
await session.resume({ interrupt, value: true, outputSchema: ticket });
```

`recover()` works the same way. Without the schema, or with another one, the call rejects with `ResumeIncompatible`.
