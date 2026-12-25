---
title: Limits
description: "Cap the turns, model requests and tool calls of a run, and handle a run that was stopped."
---

# Limits

A model decides by itself how many steps it takes, so a confused one can loop and spend money. Every Agent has limits that stop it. You can change them for the Agent or for one call.

## Quickstart

This script reviews a pull request with a tighter limit than the Agent's default, gives up after two minutes, and prints how the execution ended:

```ts
// review.ts
import { Agent, stream, text } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const REVIEW_TIMEOUT_MS = 120_000;

const reviewer = new Agent({
  id: "reviewer",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You review pull requests. List bugs first, then style problems.",
  limits: { maxTurns: 10 },
});

const run = reviewer.stream("Review this change: rename getUser() to findUser().", {
  id: "review-128",
  limits: { maxToolCalls: 30 },
});
const timer = setTimeout(
  () => void reviewer.abort("review-128", { reason: "Took longer than two minutes" }),
  REVIEW_TIMEOUT_MS,
);

try {
  for await (const event of run) {
    if (event.type === text.delta) process.stdout.write(event.payload.delta);
    if (event.type === stream.error) throw new Error(event.payload.error.message);
    if (event.type === stream.end) console.log(`\n[${event.payload.status}] ${event.payload.reason ?? ""}`);
  }
} finally {
  clearTimeout(timer);
}
```

Run it with `node --env-file=.env review.ts` in a project set up as in [Installation](../installation.md).

- The execution gets the ID `review-128`, so code that never saw `run`, such as the timer, can reach it with `reviewer.abort()`.
- The limits merge: this execution may take 10 turns (from the Agent) and 30 tool calls (from the call); the model-attempt limit keeps its default of 64.
- The last line shows how the execution ended. Usually that is `[completed]`. If the model needed more than 10 turns, it is `[stopped] MaxTurns`. If the timer fired first, it is `[cancelled] Took longer than two minutes`.

## Limit how long a run can go

Limits stop a confused model from looping forever and cap what one execution can cost. Each counts per execution:

| Limit | Counts | Default |
| --- | --- | --- |
| `maxTurns` | Turns. A **turn** is one model response plus the tools it asked for. | 32 |
| `maxModelAttempts` | Model requests, including retries after a failed request and model calls a tool makes through `context.models` | 64 |
| `maxToolCalls` | Tool calls that ran | 128 |
| `outputRetries` | Repair turns after a final answer fails the call's `outputSchema`; `0` turns repair off | 1 |

```ts
const agent = new Agent({
  id: "researcher",
  model,
  limits: { maxTurns: 8, maxToolCalls: 20 },
});

// Tighter limits for one call only:
const quick = await agent.generate("Quick question.", { limits: { maxTurns: 2 } });
console.log(quick.status); // "stopped" if two turns were not enough
```

Per-call limits are merged over the Agent's, key by key, and may be higher or lower. Each value must be a positive integer; anything else throws `InvalidConfiguration` before the execution starts. `agent.getLimits()` returns the Agent's limits including defaults.

Limits count turns and calls, not time or tokens. To stop after a period of time, cancel the execution from a timer, as the [quickstart](#quickstart) does. To cap output length per response, use a provider option such as `max_output_tokens` in [`modelOptions`](models.md#change-the-model-for-one-call).

### What "stopped" means

When an execution reaches a limit, it ends with status `"stopped"` instead of `"completed"`. `generate()` returns normally, so check the status before you trust the answer:

```ts
const result = await agent.generate("Compare our three pricing plans.", { limits: { maxTurns: 4 } });
if (result.status === "stopped") {
  // The model ran out of turns. The last message may be a tool result, not an answer.
}
```

- The execution stops at a boundary: before the next turn (`maxTurns`), before the next model request (`maxModelAttempts`) or before the next tool call (`maxToolCalls`). Work already done is kept. With `maxTurns: 1` and a tool call, `messages` ends with the tool's result and holds no answer at all.
- Tool calls the model asked for that never ran get the result `Execution stopped`, so the history stays valid if you continue the conversation.
- The `stream.end` event says why in `reason`: `"MaxTurns"`, `"MaxModelAttempts"` or `"MaxToolCalls"`. A plugin can also stop an execution, with `ToolDecision.stop(reason)` or `TurnDecision.stop(reason)`; then `reason` is the plugin's. The `generate()` result carries the same `reason`.
