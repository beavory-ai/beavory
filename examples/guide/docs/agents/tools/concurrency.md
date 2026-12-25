---
title: Run tools in parallel
description: "Run several tool calls at the same time, or make one run alone."
---

# Run tools in parallel

A model can ask for several tools in one response. Beavory runs them together by default, and you decide which ones must not overlap.

## Run tools at the same time, or one at a time

When the model asks for several tools in one response, Beavory runs up to three at the same time. Change the limit for the whole Agent with `toolConcurrency`:

```ts
const agent = new Agent({ id: "researcher", model, toolConcurrency: 5, tools: { search: searchProducts, get_price: getPrice } });
```

Set `exclusive: true` on a tool that must not overlap other calls, such as one that writes files or changes an order:

```ts
import { writeFile } from "node:fs/promises";

const writeNote = defineTool({
  name: "write_note",
  description: "Save a note to disk.",
  inputSchema: z.object({ path: z.string(), content: z.string() }),
  exclusive: true,
  execute: async ({ path, content }) => {
    await writeFile(path, content);
    return { written: path };
  },
});
```

Calls run in the order the model wrote them, in groups. Consecutive ordinary calls form one group and run together, up to the concurrency limit. An exclusive call is a group of its own: the calls before it finish first, it runs alone, and later calls wait until it is done. For the calls `read, read, write_note, read` with the default limit, the two reads run together, then `write_note`, then the last read.

Running at the same time means your tools can interleave. Two calls that read and then update the same record can overwrite each other; mark such a tool `exclusive`, or set `toolConcurrency: 1` to run every call one at a time.

The `maxToolCalls` limit (128 by default) counts calls across the execution. When the model asks for more calls than are left, the extra calls don't run: each gets the result `Execution stopped`, and the execution ends with status `"stopped"`. See [Limits](../limits.md#limit-how-long-a-run-can-go).

### Side effects and restarts

Beavory saves progress between steps, but that does not make an outside side effect happen exactly once. If the process stops, or the execution is cancelled, while a tool is writing to another system, nobody knows whether the write happened. Make such tools idempotent, for example by sending an idempotency key to the other system, and add `recovery` so Beavory can find out after a restart what happened; see the [defineTool reference: recovery](../../../reference/define-tool.md#recovery) and [Recover after a crash](../../state/recovery.md#tool-calls-recovery-and-tooloutcomeunknown).
