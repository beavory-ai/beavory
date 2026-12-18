---
title: Code Mode
description: Give an agent with many tools one codemode tool. The model searches your tools and writes one short script that calls them, with @tessar/code-mode.
---

# Code Mode

Code Mode is for agents with many tools. Instead of sending every tool definition to the model, `@tessar/code-mode` gives it one tool, `codemode`. Its description lists only your tool namespaces (groups such as `calendar` or `mail`). The model calls `codemode.search()` and `codemode.describe()` inside a script to find the tools it needs and read their TypeScript declarations, then writes a short JavaScript script that calls them, filters the results and returns only what it needs.

The context stays small however many tools you add, several dependent calls cost one model round trip, and large intermediate results never reach the model.

## Quickstart

Install the package:

```sh
npm install @tessar/code-mode
```

Save this as `code-mode.ts`. The scripted model writes the script a real model would write, so it runs without an API key:

```ts
import { Agent, AssistantMessage, Controller, MessageCodec } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { ScriptedProvider } from "@tessar/core/testing";
import { CodeModePlugin } from "@tessar/code-mode";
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
const model = new ScriptedProvider([
  {
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolCallId: "call-1", name: "codemode", arguments: { code: script } },
      ])),
      finishReason: "tool_calls",
    },
  },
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

The model saw one tool. It got back the two lines the script returned, not the raw events.

What to know:

- `tools` maps namespace names to tools. A script calls a tool by its path, `<namespace>.<toolName>`, such as `calendar.listEvents`.
- Tools listed here are callable only from scripts. Register a tool on the Agent as well if the model should also call it directly.
- A script that fails returns `{ error, logs }` to the model, so it can read the error and try again.
- Each script runs in a new Node process with no file access, no `require`, `import` or `fetch`, and a 60-second timeout (`timeoutMs`). Your tools run in your process, not in the script's.

## When to use Code Mode

- **Use it** when an agent has many tools, dozens or more, or when tasks chain several calls and filter large results.
- **Skip it** for a handful of tools. Register them on the Agent: the model sees every declaration up front and calls them directly.

## Help the model find your tools

The model never guesses a tool: it searches, reads the declaration with `codemode.describe(path)`, then calls it. To make that work well:

- Write tool descriptions with the words people use when they ask for the task. The default search, `KeywordToolSearch`, ranks on names, descriptions and schema fields.
- Give each tool an `outputSchema`, as `listEvents` has above. Its declaration then shows the return type, and scripts can use results without guessing.
- Pin the few tools most conversations need. Their declarations appear in the `codemode` description, so the model can call them on its first turn without searching:

```ts
new CodeModePlugin({
  tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
  pinned: ["calendar.listEvents"],
});
```

Pinned tools stay searchable. An unknown path in `pinned` throws `InvalidConfiguration`. To rank with embeddings or a search service, implement the `ToolSearch` interface and pass it as `search`; see the [README](../../../plugins/code-mode/README.md#tool-search).

## Require approval for some calls

`tool.before` hooks see the `codemode` call, not the tool calls inside a script. List the paths that need a person's approval in `requireApproval` instead:

```ts
new CodeModePlugin({
  tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
  requireApproval: ["mail.sendEmail"],
});
```

When a script reaches `mail.sendEmail`, the run suspends. The interrupt's payload is a `CodeModePending` value, `{ kind: "approval", tool, input }`, which your UI shows. Resume with the person's answer:

```ts
await session.resume({ interruptId, value: { approved: true } });
```

- On resume, the script runs again from the start. Calls that already finished return their saved results without running again.
- So a script that can pause must be deterministic. If it reaches the approved call with different input, the run ends with `CodeReplayDiverged` and the tool does not run. The `codemode` description tells the model this.
- Declining ends the run with `CodeApprovalDeclined`. Calls made before it stay done.
- A tool you must never run from a script does not belong in `tools` at all.

## Run scripts in a sandbox

Scripts run in a Node process on the host by default. Its `node:vm` context is not a security boundary, and the process can open network connections. To run model-written code you do not trust, pass a [sandbox](sandbox.md). One sandbox can serve both Workspace and Code Mode:

```ts
import { Agent, Controller } from "@tessar/core";
import { CodeModePlugin } from "@tessar/code-mode";
import { DockerSandbox } from "@tessar/sandbox";
import { WorkspacePlugin } from "@tessar/workspace";

const sandbox = new DockerSandbox({ root: process.cwd() });
const agent = new Agent({ id: "assistant", model });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents, createEvent] }, sandbox }),
  ],
});
try {
  await controller.initialize(); // starts the sandbox once
  // ...
} finally {
  await controller.dispose();
  await sandbox.close();
}
```

- The sandbox needs `node` 24.22.1 or newer on its PATH. The default `DockerSandbox` image has it.
- Your tools still run on the host, so their credentials never enter the sandbox.
- You own the sandbox: the plugin starts it but never closes it.

## Limit large results

Results pass to the model unchanged. To cap what a script can put into the context, set `transformResult`. `truncateResult` shortens long arrays, strings and objects and keeps the value valid JSON:

```ts
import { CodeModePlugin, truncateResult } from "@tessar/code-mode";

new CodeModePlugin({
  tools: { calendar: [listEvents] },
  transformResult: result => truncateResult(result, { maxTokens: 2000 }),
});
```

## Use Code Mode without the plugin

`createRunCode()` builds the same tool for an Agent without a Controller:

```ts
import { createRunCode } from "@tessar/code-mode";

const runCode = createRunCode({ tools: { calendar: [listEvents, createEvent] } });
const agent = new Agent({ id: "assistant", model, tools: { codemode: runCode } });
```

It does not support approval: `requireApproval` throws `InvalidConfiguration`, and a tool that suspends rejects inside the script. Use the plugin when you need either.

## Next

| Goal | Start here |
| --- | --- |
| Choose and set up a sandbox | [Sandbox](sandbox.md) |
| Give the agent file and shell tools | [Workspace tools](workspace-tools.md) |
| Write tools with good schemas | [Tools](../docs/tools.md) |
| Answer suspended runs from a Session | [Sessions and threads](../docs/sessions-and-threads.md) |

The [`@tessar/code-mode` README](../../../plugins/code-mode/README.md) has the full API: the `search` and `describe` results, error names, progress events, limits, the replay rules and the `ToolSearch` interface.
