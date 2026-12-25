---
title: Agents in a graph
description: "Call Agents from nodes, and mix them with plain TypeScript."
---

# Agents in a graph

A graph fixes the order of the work. Inside a step, an Agent can still decide how to do it.

## Nodes that call Agents, and plain TypeScript nodes

A node is a function, so it can do anything your code can. Choose by what the step needs.

**Plain TypeScript nodes** do the work that has one right answer: load a record, validate data, call an API, save a result. They are fast, free and easy to test. This node saves the summary and changes no state:

```ts
// src/nodes/save.ts
import { mkdir, writeFile } from "node:fs/promises";
import type { State } from "../state.js";

const REPORTS_DIR = "reports";

export async function save(state: Readonly<State>): Promise<void> {
  await mkdir(REPORTS_DIR, { recursive: true });
  await writeFile(`${REPORTS_DIR}/${state.topic}.md`, state.summary ?? "");
}
```

**Agent nodes** do the work that needs a model: research, writing, judging. Define the Agent once, outside the node, and call it with `generate()` or `stream()` as `research` and `analyze` do. Things to know:

- **Pass `ctx.signal`.** Then a cancelled run, or a failure in another node of the same step, also stops the model call.
- **Read the text from `result.messages`.** Store the text or a decision in state, not the whole result: state is merged, stored and sent to clients.
- **Failures.** Neither `generate()` nor `stream()` throws for a failed model call: `generate()` resolves with `status: "failed"` and `error` set, and `stream()` ends with a `stream.end` event whose `error` is set. Check it, as `analyze` and `research` do, and throw, so the graph turns it into `GraphNodeFailed`; otherwise a failed call looks like an empty answer.
- **Status.** An execution that ends early has `result.status` `"stopped"` (a limit ended it) or `"suspended"` (a tool is waiting for an answer). The graph cannot answer an Agent's tool interruption. Check the status and throw, or route on it. For an approval step, use a [graph interruption](suspend-and-resume.md#wait-for-a-person) instead of a tool that waits.
- **No memory between calls.** Each call is a new execution. Put everything the Agent needs into the prompt from state, as `research` does with the notes it already has.

A good split is to let the Agent produce text and a plain node or route make the decision: `analyze` turns the answer into `ready`, and `afterAnalyze` reads `ready`.
