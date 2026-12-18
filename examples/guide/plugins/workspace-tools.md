---
title: Workspace tools
description: Let an agent read and edit project files and run shell commands with @tessar/workspace, in a sandbox or on the host.
---

# Workspace tools

`@tessar/workspace` gives an agent the tools a coding agent needs in a project directory: `read_file`, `edit_file` and `apply_patch` for files, and `exec_command` for shell commands, with `command_output` and `stop_command` for commands that run in the background. Pass a [sandbox](sandbox.md) and commands run isolated from the rest of your machine.

## Quickstart

Install the plugin and a sandbox:

```sh
npm install @tessar/workspace @tessar/sandbox
```

Register the plugin on a Controller. Save this as `workspace.ts`, with `model` from the [quick start](../docs/quick-start.md):

```ts
import { Agent, Controller } from "@tessar/core";
import { LocalSandbox } from "@tessar/sandbox";
import { WorkspacePlugin } from "@tessar/workspace";

const sandbox = new LocalSandbox({ root: process.cwd() });
const agent = new Agent({ id: "workspace-editor", model });
const controller = new Controller({
  id: "workspace",
  agent,
  plugins: [new WorkspacePlugin({ sandbox })],
});

try {
  await controller.initialize(); // also starts the sandbox
  const result = await agent.generate("Read package.json and tell me the package name.");
  console.log(result.output);
} finally {
  await controller.dispose();
  await sandbox.close();
}
```

Run `node workspace.ts` from a project directory. The agent reads `package.json` with `read_file` and answers with the name.

What to know:

- Pass exactly one of `sandbox` or `root`. `LocalSandbox` runs on Linux and macOS; on Windows use `DockerSandbox`. [Sandbox](sandbox.md) helps you pick.
- You own the sandbox. The plugin starts it during `initialize()` but never closes it, so you can share it with [Code Mode](code-mode.md).
- Relative paths start at the project root. With a sandbox, the file tools reject paths outside it, including through `..` and links.
- `apply_patch`, `edit_file` and `exec_command` run one at a time when the model asks for several in one turn, so a command never sees a half-written file. `read_file` calls run together.

## When to use a sandbox

- **With a sandbox**: commands get only the project, no network unless you allow hosts, and no access to your credentials. Use it whenever the model writes the commands.
- **Without one**, `new WorkspacePlugin({ root: process.cwd() })`: every tool runs on the host with your operating-system permissions, and `exec_command` is on, so the model can run any command your user can. Use it only when you trust the model with your account, or turn off `exec_command` and gate tools in [`tool.before`](plugins-and-hooks.md#block-a-tool).

## Choose the tools

Every tool is on by default. Set a tool to `false` to remove it, `name` to change the name the model sees, and `confine` to control where a file tool may reach:

```ts
const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    apply_patch: false,
    edit_file: { name: "update_file" },
    read_file: { confine: false },
  },
});
```

- Here the agent can still edit only inside the project, but it can read files anywhere the host user can.
- Without a sandbox, file tools are not confined. A confined file tool there needs `exec_command: false`, since an unsandboxed shell can reach any file.
- File tools can read and edit any file in the project, `.env` included. A sandbox's `denyRead` list applies to commands only.

## Run commands

`exec_command` takes a `command` and a short `reason`, which `tool.before` hooks can read to apply policy or ask for approval. It returns `{ stdout, stderr, exitCode, truncated }`. Set options or turn it off:

```ts
const commands = new WorkspacePlugin({
  sandbox,
  tools: { exec_command: { timeoutMs: 60_000, env: { NODE_ENV: "test" } } },
});
const noCommands = new WorkspacePlugin({ root: process.cwd(), tools: { exec_command: false } });
```

- A command times out after 30 seconds by default and throws `CommandTimeout`. The processes it started are stopped with it.
- Output keeps the last 2,000 lines or 50 KiB; `truncated` is `true` when some was dropped.
- On the host, commands get only a few basic variables (`PATH`, `HOME` and similar), so your secrets do not leak by default. In a sandbox they get the sandbox's environment. `env` adds to either.
- `exec_command: false` also removes `command_output` and `stop_command`.

### Background commands

For a dev server or a watcher, the model sets `background: true`. The call returns `{ jobId }` at once. The model reads the end of the output with `command_output({ jobId })` and stops the command with `stop_command({ jobId })`. When the command exits, the Session gets a message with its exit code, which starts a new turn if the agent is idle.

Background commands need a [Session](../docs/sessions-and-threads.md). They belong to it and are stopped, with their output deleted, when it closes. A Session runs at most 8 at a time by default.

## Use the tools without the plugin

Register only the tools you need on an Agent. Each factory takes `sandbox` or `root`, and the key in `tools` is the name the model sees:

```ts
import { Agent } from "@tessar/core";
import { createEditFile, createReadFile } from "@tessar/workspace";

const agent = new Agent({
  id: "workspace-reader",
  model,
  tools: {
    read_file: createReadFile({ sandbox }),
    edit_file: createEditFile({ sandbox }),
  },
});
```

`createExecCommand` works the same way, but it has no background mode: that needs the plugin and a Session.

## Recover an interrupted edit

If your process stops while `edit_file` or `apply_patch` is writing, Tessar cannot know whether the write landed. With [persistent storage](../integrations/storage.md), you can tell it and continue the original run:

```ts
import { WorkspacePlugin, type EditRecoveryDecision } from "@tessar/workspace";

const decisions = new Map<string, EditRecoveryDecision>();
const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    edit_file: {
      reconcile: ({ toolExecutionId }) => decisions.get(toolExecutionId) ?? "unknown",
    },
  },
});

// After a person confirms the interrupted edit landed:
decisions.set(toolExecutionId, "completed");
await session.recover({ streamId });
```

- `completed` restores the result and continues the run. `safeToRetry` runs the edit again. `unknown` cancels the run and records that the edit may have been applied; the next message starts a new run on the same Thread.
- `apply_patch` takes `reconcile` the same way. Its callback returns an object instead, such as `{ status: "completed", paths }` listing every path in the patch; see the README.

## Next

| Goal | Start here |
| --- | --- |
| Pick and configure a sandbox | [Sandbox](sandbox.md) |
| Ask a person before a command runs | [Plugins and hooks](plugins-and-hooks.md#ask-a-person-before-a-tool-runs) |
| Serve the agent over HTTP | [Server](../docs/server/index.md) |
| Persist conversations so recovery can find them | [Storage](../integrations/storage.md) |

The [`@tessar/workspace` README](../../../plugins/workspace/README.md) has the full API: each tool's input and result, `exec_command` options and defaults, path handling with `DockerSandbox` on Windows, and the recovery callbacks.
