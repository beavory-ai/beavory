---
title: Example plugins
description: Copy-ready application plugins that add environment context, ask a person before sensitive tools run, and block one tool, with how each one works and how to adapt it.
---

# Example plugins

The repository ships three small plugins in [`examples/plugins/`](../../plugins/). They are not published packages: copy the file you need into your application and change its policy. Each one uses only public `@tessar/core` APIs and shows one pattern from [Plugins and hooks](plugins-and-hooks.md), so they are also a good starting point when you write your own.

| Plugin | What it does | Pattern |
| --- | --- | --- |
| [`EnvironmentContextPlugin`](../../plugins/environment-context.ts) | Tells the model the current time, time zone, operating system and working directory. | `context.prepare` transformation |
| [`ToolApprovalPlugin`](../../plugins/tool-approval.ts) | Pauses before the tools you name until a person approves. | `tool.before` decision with an interruption |
| [`BlockWritePlugin`](../../plugins/block-write.ts) | Denies every call to a tool named `write`. | `tool.before` decision |

## Quickstart

Copy the files into your project, then pass instances to the Controller of your Agent. This example guards an email tool; the scripted model tries to send one, so it runs without an API key:

```ts
import { Agent, AssistantMessage, Controller, MessageCodec } from "@tessar/core";
import { defineTool } from "@tessar/core/tool";
import { ScriptedProvider } from "@tessar/core/testing";
import { z } from "zod";
import { EnvironmentContextPlugin } from "./environment-context.js";
import { ToolApprovalPlugin } from "./tool-approval.js";

const sendEmail = defineTool({
  name: "send_email",
  description: "Send an email.",
  inputSchema: z.object({ to: z.string(), body: z.string() }),
  execute: () => ({ sent: true }),
});

const model = new ScriptedProvider([
  {
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolCallId: "call-1", toolName: "send_email", arguments: { to: "ana@example.com", body: "Hi!" } },
      ])),
      finishReason: "tool_calls",
    },
  },
  { text: "I did not send the email." },
]);

const agent = new Agent({ id: "assistant", model, tools: { send_email: sendEmail } });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new EnvironmentContextPlugin(),
    new ToolApprovalPlugin(["send_email", "delete_document"]),
  ],
});

try {
  await controller.initialize();
  const outcome = await agent.generate("Email Ana to say hi.");
  console.log(outcome.status, outcome.interrupt?.payload);
} finally {
  await controller.dispose();
}
```

It prints:

```text
suspended {
  toolName: 'send_email',
  arguments: { to: 'ana@example.com', body: 'Hi!' }
}
```

The model's request carried an extra instruction section with the environment, and its email call stopped before `send_email` ran. Your app now shows the payload to a person and answers, as described below. Pick only the plugins your application needs; they do not depend on each other.

## When to copy and when to write your own

| You need | Do this |
| --- | --- |
| Current time and machine facts in every request | Copy `EnvironmentContextPlugin` and remove the lines you do not want |
| A person to approve some tools, with the same yes/no question for each | Copy `ToolApprovalPlugin` as is |
| Approval with more context, such as an amount or a reason field | Start from `ToolApprovalPlugin`, add a `payloadSchema` and a richer `responseSchema` |
| A fixed rule that refuses a tool | Start from `BlockWritePlugin` |
| Approval for tools called inside Code Mode scripts | Use Code Mode's `requireApproval`; see [Code Mode](code-mode.md#require-approval-for-some-calls) |

## Give the model the current time and environment

`EnvironmentContextPlugin` hooks `context.prepare` and appends one instruction section to every model request, wrapped in an `environment-context` tag:

```text
Current time (UTC): 2026-12-18T08:59:18.622Z
Time zone: Asia/Saigon
Operating system: win32 10.0.26300
Architecture: x64
Node.js: v24.22.2
Working directory: C:\workspace\app
```

Because `context.prepare` runs before each request and never writes to the stored history, the time stays current through a long conversation and old timestamps do not pile up in the Thread.

- The values describe the process running Tessar. On a server, that is the server's clock, time zone, operating system and directory, not the user's device. For the user's time zone, pass it per request with `agent.generate(input, { context: { timeZone } })` and read `execution.context` in the hook, as in [Plugins and hooks](plugins-and-hooks.md#pass-request-data-to-hooks).
- It reads no environment variables or credentials. Keep it that way if you add lines: everything in the section is sent to the model provider.
- The section has `order` 1000 (`ENVIRONMENT_ORDER`), after the Agent's instructions. Change it to move the section relative to other sections. Since the text changes on every request, keep it after stable sections so providers can cache the start of the prompt.

## Ask a person before sensitive tools run

`ToolApprovalPlugin` takes the tool names to guard. Its `tool.before` hook ignores every other tool. For a guarded tool it returns `execution.suspend()` with `{ toolName, arguments }` as the payload, so the run stops before the tool does anything. Show the payload in your UI and pass the person's answer back:

```ts
await session.resume({ interrupt, value: { approved: approvedByUser } });
```

Without a Session, pass the interrupt from the outcome back with `agent.generate({ resume: { interrupt, value: { approved } } })`.

What happens next:

- `{ approved: true }` lets the tool run, and the execution continues as if nothing had paused it.
- `{ approved: false }` gives the model `The user declined this action.` as the tool result. The run continues and the model answers without the tool's effect.
- The answer must be exactly `{ approved: boolean }`; the schema is strict. Anything else, including extra keys, is rejected with `InvalidData` and the interrupt stays pending, so the person can answer again.

Things to keep in mind when you adapt it:

- The file declares its interruption in core's `InterruptionMap` under `tool-approval:confirm`, so a typed Agent lists it in `outcome.interrupt` and `resume` checks the `{ approved }` answer at compile time ([Type plugin tools and interruptions](plugins-and-hooks.md#type-plugin-tools-and-interruptions)). Keep the key equal to the interruption's id if you rename the plugin. When your application declares other interruptions or has tools with a `responseSchema`, check `interrupt.definitionId === "tool-approval:confirm"` before you resume.

- The plugin sets `configurationId` from its sorted tool list. If you restart with a different list, interrupts saved under the old list fail to resume with `ResumeIncompatible`. That is deliberate: an approval asked under one policy should not be answered under another. Change the list when no approvals are pending.
- Pending approvals survive a restart only with a persistent [storage backend](../integrations/storage.md). With the default in-memory storage they are lost when the process exits.
- The approval is collected from a person. The plugin never asks the model to approve its own action, and it should not: a model that can approve its own calls makes the approval meaningless.
- The hook sees every call to a guarded tool, from any source. It does not see tools called inside a Code Mode script, which run under the single `codemode` call.
- Approval runs before the tool, not around it. If an approved tool has an external effect and the process stops while it runs, the tool needs its own recovery path; see [Tools](../docs/tools.md).

## Block one tool

`BlockWritePlugin` is the smallest useful policy. Its `tool.before` hook returns `{ decision: "deny", reason: "Write tool disabled" }` for any call to a tool named `write`. The model gets the reason as the tool result and the run continues, so the model can tell the user or try something else.

The file also has a default export, `export default new BlockWritePlugin()`, so a host can load it from a plugin directory with `PluginManager`; see [Package and load plugins](authoring.md). To block a different tool, change `WRITE_TOOL_NAME`. To block several tools, compare against a `Set`, as `ToolApprovalPlugin` does. Use `ToolDecision.stop(reason)` instead of `deny` if any attempt to call the tool should end the whole run.

## Related

| Goal | Start here |
| --- | --- |
| Understand the hooks these plugins use | [Plugins and hooks](plugins-and-hooks.md) |
| Approve tools inside Code Mode scripts | [Code Mode](code-mode.md#require-approval-for-some-calls) |
| Load plugins from a folder | [Package and load plugins](authoring.md) |
| Write tools that ask the user themselves | [Tools](../docs/tools.md) |

The full plugin API is in the [Plugin reference](../reference/plugin.md).
