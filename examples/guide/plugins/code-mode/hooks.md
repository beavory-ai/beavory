---
title: Hooks and control
description: "Which hooks run for the calls inside a script, and how to control them."
---

# Hooks and control

Calls inside a script are not separate tool calls of the model, so they behave differently for your plugins.

## Hooks and inner calls

From Beavory's point of view, a script is one tool call: `codemode`. Hooks follow that:

- `tool.prepare`, `tool.before`, `tool.start`, `tool.result` and `tool.end` run for the `codemode` call, not for the tools the script calls. A `tool.before` policy that blocks `sendEmail`, like the ones in [Example plugins](../examples.md), does not stop a script from calling `mail.sendEmail`.
- A `tool.before` hook can still read the script in `event.payload.arguments.code` and deny the whole `codemode` call.
- Each inner call that runs is reported as progress of `codemode`, through `tool.progress` events (`toolExecutionId` is the `codemode` call's):

```ts
// payload.progress of each tool.progress event, for a script that called listEvents twice:
// { tool: "calendar.listEvents", seq: 0, status: "started" }
// { tool: "calendar.listEvents", seq: 0, status: "completed" }
// { tool: "calendar.listEvents", seq: 1, status: "started" }
// { tool: "calendar.listEvents", seq: 1, status: "completed" }
```

`seq` is the call's position in the script. `status` is `failed` when the tool throws or its result is rejected. When an inner tool that declares a `progressSchema` reports its own progress with `context.progress(value)`, it arrives as `{ tool, seq, progress: value }`. Show these in your UI to tell the user which tool the script is running. A call answered from a stored result after an approval does not run and emits nothing.

Lines the script writes to `console` arrive the same way as `{ logs }`, while the script runs. They are gathered and sent once they reach 8 KiB as JSON or after 100 ms, and always before the next call's status, so the order is kept. Reporting stops at the first line that would take the reported lines past 1,000,000 characters as JSON, so a script that logs a lot cannot flood a slow stream consumer; the result's `logs` is trimmed separately, as described above. A script that runs again after an approval reports only the lines written after the call it paused at.

`@beavory/code-mode` declares `codemode` in core's `ToolMap`, so with a typed Agent these progress values, the `{ result, logs }` or `{ error, logs }` output and the paused run's `CodeModePending` payload are typed without a cast:

```ts
import { tool } from "@beavory/core";

for await (const event of agent.stream("What is on my calendar today?")) {
  if (event.type !== tool.progress || event.payload.toolName !== "codemode") continue;
  const progress = event.payload.progress;
  if ("logs" in progress) for (const line of progress.logs) console.log("script:", line);
  else if ("status" in progress) console.log(progress.tool, progress.status);
}
```

An inner tool that declares a `contextSchema` reads `context.context` as it would when the Agent calls it: Code Mode parses the execution context with that schema at each call. Inner tools are not registered on the Controller, so admission does not check their `contextSchema` before the model runs. A context the schema rejects fails that call with `InvalidData`, which the script can catch.

So control inner calls in Code Mode's own options: a tool that needs a person's approval inside scripts goes in `requireApproval`, and a tool a script must never call does not go in `tools` at all.

## Choosing how to control inner calls

| You need | Use |
| --- | --- |
| A person approves some calls a script makes | `requireApproval` with `CodeModePlugin` |
| A tool asks the person for its own input | A tool with `context.suspend()` and `responseSchema`, listed in `tools`, with `CodeModePlugin` |
| A script must never call a tool | Leave it out of `tools` |
| Block or inspect the whole script | A `tool.before` hook on `codemode`, reading `arguments.code` |
| Show which tool a script is running | `tool.progress` events with `{ tool, seq, status }` |
| Show a script's console output as it runs | `tool.progress` events with `{ logs }` |
| Approval without a Controller plugin | Not possible; use `CodeModePlugin` |
