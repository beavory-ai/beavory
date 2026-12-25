---
title: Code Mode overview
description: "Give an Agent many tools through one tool that runs short scripts."
---

# Code Mode overview

Code Mode is for agents with many tools. Normally every tool's name, description and input schema goes into every model request, and every tool call costs a model round trip: the model calls a tool, reads the whole result, then decides on the next call. With dozens of tools the definitions fill the context, and a task that chains five calls takes five round trips and puts every intermediate result in front of the model.

`@beavory/code-mode` replaces all of that with one tool, `codemode`. Its description lists only your tool namespaces (groups such as `calendar` or `mail`). Inside a script, the model calls `codemode.search()` and `codemode.describe()` to find the tools it needs and read their TypeScript declarations, then writes a short JavaScript script that calls them, filters the results and returns only what it needs. The context stays small however many tools you add, several dependent calls cost one round trip, and large intermediate results never reach the model.

Code Mode is a [plugin](../plugins-and-hooks/index.md). Your tools stay ordinary Beavory tools made with `defineTool`, and they run in your process; only the model's script runs in a separate Node process.

## Quickstart

Install the package:

```sh
npm install @beavory/code-mode
```

Save this as `code-mode.ts`. The scripted model writes the script a real model would write, so it runs without an API key:

```ts
import { Agent, Controller } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { z } from "zod";

const listEvents = defineTool({
  name: "listEvents",
  description: "List calendar events on one day.",
  inputSchema: z.object({ date: z.string().describe("YYYY-MM-DD") }),
  outputSchema: z.array(z.object({ title: z.string(), start: z.string() })),
  execute: () => [{ title: "Standup", start: "09:00" }, { title: "Review", start: "15:00" }],
});

const sendEmail = defineTool({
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
| Per-call hooks (`tool.before`, `tool.end`) | Run for each tool | Run for `codemode` only; see [Hooks and inner calls](hooks.md#hooks-and-inner-calls) |
| Extra moving parts | None | A Node process per script, optionally a [sandbox](../sandbox/index.md) |

You can mix both. Tools on the Agent stay directly callable; tools listed in Code Mode are callable only from scripts. A tool you want in both places goes in both.

## In this section

| Page | What it covers |
| --- | --- |
| [Tools and search](tools.md) | Group tools into namespaces, and help the model find the right one. |
| [Scripts](scripts.md) | What a script can do, what comes back, and where it runs. |
| [Suspend and resume](suspend-and-resume.md) | Require approval for some of the calls a script makes, then continue the script. |
| [Hooks and control](hooks.md) | Which hooks run for the calls inside a script, and how to control them. |
| [Use without the plugin](without-plugin.md) | Add the `codemode` tool to one Agent yourself. |

## Related

| Goal | Start here |
| --- | --- |
| Choose and set up a sandbox | [Sandbox](../sandbox/index.md) |
| Give the agent file and shell tools | [Workspace tools](../workspace-tools/index.md) |
| Write tools with good schemas | [Tools](../../docs/agents/tools/index.md) |
| Answer suspended runs from a Session | [Sessions](../../docs/sessions/index.md) |
| Keep pending approvals across restarts | [Storage](../../integrations/storage.md) |
| Write your own plugin or hook | [Plugins and hooks](../plugins-and-hooks/index.md) |

The [`@beavory/code-mode` README](../../../../plugins/code-mode/README.md) has the full API: every option and default, the `search` and `describe` results, error names, progress events, limits, the replay rules and the `ToolSearch` interface.
