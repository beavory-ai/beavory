---
title: Recover a tool call
description: "Make sure a payment or an email happens once, even when the process stops in the middle."
---

# Recover a tool call

A tool that only reads can simply run again. A tool that charges a card can't: if your process stops during the call, running it again may charge twice.

## Find out what happened

When the crash happened while a tool was running, its action may or may not have happened: the payment may have gone through, the email may have been sent. Beavory never guesses. Without help, recovery ends the answer as `cancelled` with reason `ToolOutcomeUnknown`, and the model's history gets this tool result in place of the missing one:

```
Tool execution was interrupted. Its effects may already have been applied.
```

The tool does not run again. Input queued behind the answer is kept, so the next message can ask the model what to do, or a person can check the external system.

To let recovery find out what happened, give the tool a `recovery`. Beavory saves the tool's **idempotency key**, an ID for this one call, before the tool runs. After a crash, it passes the key to `reconcile()`, which checks the outside system:

```ts
import { defineTool } from "@beavory/core/tool";
import { z } from "zod";

interface Charge { id: string; amountCents: number }
declare const payments: {
  charge(request: { amountCents: number; idempotencyKey: string }): Promise<Charge>;
  findCharge(idempotencyKey: string): Promise<Charge | null>;
};

const chargeOrder = defineTool({
  name: "charge_order",
  description: "Charge the customer for an order.",
  inputSchema: z.object({ orderId: z.string(), amountCents: z.number().int() }),
  recovery: {
    idempotencyKey: (_input, { id }) => id,
    reconcile: async ({ key }) => {
      const charge = await payments.findCharge(key);
      if (!charge) return { status: "safeToRetry" };
      return { status: "completed", output: `Charged ${charge.amountCents} cents (${charge.id}).` };
    },
  },
  execute: async ({ amountCents }, context) => {
    // The same ID the key was built from, so the provider deduplicates retries.
    const charge = await payments.charge({ amountCents, idempotencyKey: context.toolExecutionId });
    return `Charged ${charge.amountCents} cents (${charge.id}).`;
  },
});
```

`reconcile()` returns one of three outcomes:

- `{ status: "completed", output }`: the action happened. The output is saved as the tool result, and the answer continues without running the tool.
- `{ status: "safeToRetry" }`: the action did not happen. The tool runs again in the original call's slot, so it does not count as an extra tool call.
- `{ status: "unknown" }`: you cannot tell either. The answer ends with `ToolOutcomeUnknown`, as without `recovery`.

Checkpoints do not make outside actions happen exactly once; your idempotency key and `reconcile()` do. For work that a plugin runs, such as a deploy started from a hook, use an **effect** instead: a registered action that Beavory runs at most once per key within a Thread and reconciles the same way. See [Reference: effects](../../../reference/plugin.md#effects).
