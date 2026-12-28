---
title: Code Mode overview
description: "Give an Agent many tools through one tool that runs short scripts."
---
# Code Mode overview

Code Mode is for agents with many tools. Normally every tool's name, description and input schema goes into every model request, and every tool call costs a model round trip: the model calls a tool, reads the whole result, then decides on the next call. With dozens of tools the definitions fill the context, and a task that chains five calls takes five round trips and puts every intermediate result in front of the model.

`@beavory/code-mode` replaces all of that with one tool, `codemode`. Its description lists only your tool namespaces (groups such as `calendar` or `mail`). Inside a script, the model calls `codemode.search()` and `codemode.describe()` to find the tools it needs and read their TypeScript declarations, then writes a short JavaScript script that calls them, filters the results and returns only what it needs. The context stays small however many tools you add, several dependent calls cost one round trip, and large intermediate results never reach the model.

Code Mode is a [plugin](../plugins-and-hooks/index.md). Your tools stay ordinary Beavory tools made with `createTool`, and they run in your process; only the model's script runs in a separate Node process.

## Quickstart

Install the package:

```npm
npm install @beavory/code-mode
```

Save this as `code-mode.ts`. The scripted model writes the script a real model would write, so it runs without an API key:

```ts
import { Agent, Controller } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { z } from "zod";

const listEvents = createTool({
  name: "listEvents",
  description: "List calendar events on one day.",
  inputSchema: z.object({ date: z.string().describe("YYYY-MM-DD") }),
  outputSchema: z.array(z.object({ title: z.string(), start: z.string() })),
  execute: () => [{ title: "Standup", start: "09:00" }, { title: "Review", start: "15:00" }],
});

const sendEmail = createTool({
  name: "sendEmail",
  description: "Send an email to one address.",
  inputSchema: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
  execute: () => ({ sent: true }),
});

// The model writes one script that calls a tool and returns only what it needs.
const script = `
const events = await calendar.listEvents({ date: "2026-12-18" });
return events.map(event => event.start + " " + event.title);
`;
const model = new MockModel([
  { toolCalls: [{ name: "codemode", input: { code: script } }] },
  { text: "You have Standup at 09:00 and Review at 15:00." },
]);

const agent = new Agent({ id: "assistant", model });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new CodeModePlugin({
      tools: { calendar: [listEvents], mail: [sendEmail] },
    }),
  ],
});

try {
  await controller.initialize();
  await agent.generate("What is on my calendar today?");

  // What the model saw, and what the script returned.
  console.log(model.calls[0]!.tools.map(tool => tool.name));
  console.log(JSON.stringify(model.calls[1]!.messages.at(-1)!.content));
} finally {
  await controller.dispose();
}
```

Run `node code-mode.ts`:

```text
[ 'codemode' ]
[{"type":"data","data":{"result":["09:00 Standup","15:00 Review"],"logs":[]}}]
```

Here is what happened:

1. `controller.initialize()` ran the plugin's setup, which registered one tool, `codemode`. The first model request carried only that tool; `listEvents` and `sendEmail` were never sent as tool definitions.
2. The model called `codemode` with a script. Code Mode started a new Node process, ran the script there, and each time the script called `calendar.listEvents(...)` it asked the host to run your tool. The tool's result went back into the script.
3. The script turned two event objects into two strings and returned them. Only that return value, wrapped as `{ result, logs }`, became the tool result the model read on its second request.

The `codemode` description the model reads looks like this (abbreviated):

```text
Run a JavaScript script and return a JSON value. Scripts call tools through namespaces.

## Workflow
`codemode.search(query)` and `codemode.describe(pathOrNamespace)` return values you can use in the same script, ...

## Rules
- The only globals are the namespaces below, `codemode` and `console`, plus standard JavaScript. ...
- Never guess a function. If you have not seen its declaration in this conversation, search and describe it first.
...

## Namespaces
- `calendar` (1 tool)
- `mail` (1 tool)
```

It grows by one line per namespace, not per tool.

## When to use Code Mode

Use Code Mode when an agent has many tools, dozens or more, or when its tasks chain several calls and filter large results. Skip it for a handful of tools: register them on the Agent, so the model sees every declaration up front and calls them directly without a discovery step.

| | Tools on the Agent | Code Mode |
| --- | --- | --- |
| What each request carries | Every tool's name, description and schema | One `codemode` tool and a list of namespaces |
| Finding a tool | The model already sees them all | The model searches and describes before its first call to a tool |
| Several dependent calls | One model round trip per call | One script, one round trip |
| What the model reads back | Every tool result in full | Only the value the script returns |
| Per-call hooks (`tool.before`, `tool.end`) | Run for each tool | Run for `codemode` only; see [Hooks and inner calls](#hooks-and-inner-calls) |
| Extra moving parts | None | A Node process per script, optionally a [sandbox](../sandbox.md) |

You can mix both. Tools on the Agent stay directly callable; tools listed in Code Mode are callable only from scripts. A tool you want in both places goes in both.

## Hooks and control

Calls inside a script are not separate tool calls of the model, so they behave differently for your plugins.

### Hooks and inner calls

From Beavory's point of view, a script is one tool call: `codemode`. Hooks follow that:

- `tool.prepare`, `tool.before`, `tool.start`, `tool.result` and `tool.end` run for the `codemode` call, not for the tools the script calls. A `tool.before` policy that blocks `sendEmail`, like the one in [Suspend and resume](../plugins-and-hooks/suspend-and-resume.md), does not stop a script from calling `mail.sendEmail`.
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

### Choosing how to control inner calls

| You need | Use |
| --- | --- |
| A person approves some calls a script makes | `requireApproval` with `CodeModePlugin` |
| A tool asks the person for its own input | A tool with `context.suspend()` and `responseSchema`, listed in `tools`, with `CodeModePlugin` |
| A script must never call a tool | Leave it out of `tools` |
| Block or inspect the whole script | A `tool.before` hook on `codemode`, reading `arguments.code` |
| Show which tool a script is running | `tool.progress` events with `{ tool, seq, status }` |
| Show a script's console output as it runs | `tool.progress` events with `{ logs }` |
| Approval without a Controller plugin | Not possible; use `CodeModePlugin` |

## Use without the plugin

You don't need a Controller for Code Mode. Create the tool and give it to your Agent.

`createRunCode()` builds the same `codemode` tool for an Agent without a Controller plugin. It takes the same options:

```ts
import { Agent } from "@beavory/core";
import { createRunCode } from "@beavory/code-mode";

const runCode = createRunCode({ tools: { calendar: [listEvents, createEvent] } });
const agent = new Agent({ id: "assistant", model, tools: { codemode: runCode } });
```

It cannot pause: calls are never stored, so there is nothing to replay. `requireApproval` throws `InvalidConfiguration`, and a call to a tool that suspends rejects inside the script. A `sandbox` passed here is started on the first run instead of at initialization, and it cannot be a function. `createRunCode()` returns a plain `Tool`, so an Agent without a `contextSchema` takes it; registered as `codemode`, its events and state still get the `ToolMap` types above.

## In this section

| Page | What it covers |
| --- | --- |
| [Tools and search](tools.md) | Group tools into namespaces, and help the model find the right one. |
| [Scripts](scripts.md) | What a script can do, what comes back, and where it runs. |
| [Suspend and resume](suspend-and-resume.md) | Require approval for some of the calls a script makes, then continue the script. |

## Related

| Goal | Start here |
| --- | --- |
| Choose and set up a sandbox | [Sandbox](../sandbox.md) |
| Give the agent file and shell tools | [Workspace tools](../workspace-tools/index.md) |
| Write tools with good schemas | [Tools](../../docs/agents/tools.md) |
| Answer suspended runs from a Session | [Sessions](../../docs/sessions/index.md) |
| Keep pending approvals across restarts | [Storage](../../integrations/storage.md) |
| Write your own plugin or hook | [Plugins and hooks](../plugins-and-hooks/index.md) |

The [`@beavory/code-mode` README](../../../../plugins/code-mode/README.md) has the full API: every option and default, the `search` and `describe` results, error names, progress events, limits, the replay rules and the `ToolSearch` interface.
