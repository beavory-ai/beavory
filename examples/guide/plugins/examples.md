---
title: Example plugins
description: Copy-ready application plugins that add environment context, ask a person before sensitive tools run, and block one tool.
---

# Example plugins

The repository ships three small plugins in [`examples/plugins/`](../../plugins/). They are not published packages: copy the file you need into your application and change its policy. Each one uses only public `@tessar/core` APIs and shows one pattern from [Plugins and hooks](plugins-and-hooks.md).

| Plugin | What it does | Pattern |
| --- | --- | --- |
| [`EnvironmentContextPlugin`](../../plugins/environment-context.ts) | Tells the model the current time, time zone, operating system and working directory. | `context.prepare` transformation |
| [`ToolApprovalPlugin`](../../plugins/tool-approval.ts) | Pauses before the tools you name until a person approves. | `tool.before` decision with an interruption |
| [`BlockWritePlugin`](../../plugins/block-write.ts) | Denies every call to a tool named `write`. | `tool.before` decision |

## Quickstart

Copy the files into your project, then pass instances to the Controller of your existing Agent:

```ts
import { Controller } from "@tessar/core";
import { EnvironmentContextPlugin } from "./environment-context.js";
import { ToolApprovalPlugin } from "./tool-approval.js";

const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new EnvironmentContextPlugin(),
    new ToolApprovalPlugin(["send_email", "delete_document"]),
  ],
});
await controller.initialize();
```

Pick only the plugins your application needs.

## Give the model the current time and environment

`EnvironmentContextPlugin` adds an `<environment-context>` instruction section on every model request, so the time stays current through a long conversation. It does not touch message history.

- The values describe the process running Tessar. On a server, that is the server's clock, operating system and directory, not the user's device.
- It reads no environment variables or credentials.
- Change `ENVIRONMENT_ORDER` to move the section relative to other instruction sections.

## Ask a person before sensitive tools run

`ToolApprovalPlugin` takes the tool names to guard. When the model calls one, the run suspends with `{ toolName, arguments }` as the payload, before the tool does anything. Show the payload in your UI and pass the person's answer back:

```ts
await session.resume({ interruptId, value: { approved: approvedByUser } });
```

Without a Session, use `agent.resume({ threadId, interruptId, value: { approved } })` and read the returned stream.

- Approval lets the tool run. Rejection sends the model a denial as the tool result, and the run continues.
- An answer that is not `{ approved: boolean }` is rejected, and the interrupt stays pending.
- The plugin sets `configurationId` from its tool list. If you restart with a different list, interrupts saved under the old list fail to resume with `ResumeIncompatible`.
- Pending approvals survive a restart only with a persistent [storage backend](../integrations/storage.md).
- If an approved tool has an external effect, give it a recovery path too; see [Tools](../docs/tools.md).

The approval is collected from a person. The plugin never asks the model to approve its own action.

## Block one tool

`BlockWritePlugin` is the smallest useful policy: it denies calls to the tool named `write` with a fixed reason. It also has a default export, so it can be loaded from a plugin directory; see [Package and load plugins](authoring.md).

## Next

| Goal | Start here |
| --- | --- |
| Understand the hooks these plugins use | [Plugins and hooks](plugins-and-hooks.md) |
| Approve tools inside Code Mode scripts | [Code Mode](code-mode.md#require-approval-for-some-calls) |
| Load plugins from a folder | [Package and load plugins](authoring.md) |

The full plugin API is in the [Plugin reference](../reference/plugin.md).
