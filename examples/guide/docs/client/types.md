---
title: Types from your server
description: "Give the client the types of your Agents and graphs."
---

# Types from your server

The client can know your tools, contexts and graphs at compile time, so a typo is an error in your editor and not in production.

## Import the server's type

When the client project can import the server's types, as in a monorepo or through a shared types package, register the server's `Beavory` once, for example in `src/beavory-client.d.ts`:

```ts
import type beavory from "../../server/src/index.js";

declare module "@beavory/client" {
  interface Register { beavory: typeof beavory }
}
```

The import is type-only, so nothing from the server, core or zod reaches the client bundle. Every handle is then typed from what the server registers:

- **`getAgent(id)` and `getGraph(id)` take only registered ids.** Any other literal id is a compile error. An id typed only as `string`, such as one from `listAgents()`, gives a handle typed for any registered Agent or graph. With several registered Agents, such a handle's `resume` takes only an interrupt narrowed by `definitionId` first, because its answer type depends on the interruption.
- **`context` takes the `contextSchema` input** of the Agent or graph. It is required for new input, a `followUp()` or a new graph run when the schema has a required key.
- **Interrupts narrow by `definitionId`.** An outcome's or state's `interrupt` has the `payload` and `response` of its tool or interruption, and a `resume` answer's `value` must match the input of that interruption's `responseSchema`. Graph answers work the same way.
- **State and outcomes carry the server's types as JSON.** `state.tools` narrows `progress` and `output` by `toolName`, a graph run's input and outcome `state` follow its state schema, and its `interrupts` narrow by `definitionId`. Dates are ISO strings, as they arrive over HTTP.
- **`output` follows the call's `outputSchema`,** as in core: a completed call's `output` is the schema's output, `JsonValue | null` without one.

Without a `Register`, or with a `Beavory` that registers no Agents and no graphs, every type is plain JSON and any id compiles. A `Beavory` with Agents but no graphs (or the reverse) rejects every literal graph (or Agent) id, as the server does. An Agent whose id is only typed as a `string`, such as one made from a generated id, accepts every id. A client in a project that cannot import the server's types stays untyped.
