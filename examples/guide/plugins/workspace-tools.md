---
title: Workspace tools
description: Let an agent read and edit project files and run shell commands with @tessar/workspace, in a sandbox or on the host.
---

# Workspace tools

Goal: let an agent work inside a local project directory.

Prerequisites: an Agent and Controller from the [quick start](../docs/quick-start.md). Read [Tools](../docs/tools.md) for results, exclusive tools and recovery, and [Plugins and hooks](plugins-and-hooks.md) for `tool.before`.

## 1. Install

```sh
npm install @tessar/workspace @tessar/sandbox
```

The release includes prebuilt native addons for x64 and arm64 on Windows, macOS and Linux (glibc 2.35 or newer). Building from source needs Rust.

## 2. Register the plugin

Pass exactly one of `sandbox` or `root`:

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

await controller.initialize(); // also starts the sandbox
// ... when done: await controller.shutdown(); await sandbox.close();
```

| Sandbox | Runs on | Isolation |
| --- | --- | --- |
| `LocalSandbox` | Linux, macOS | process (bubblewrap, `sandbox-exec`) |
| `DockerSandbox` | any OS with Docker | container |
| none: `new WorkspacePlugin({ root })` | any OS | none |

Without a sandbox, every tool, including `exec_command`, runs on the host with your operating-system permissions. Use `{ root }` only when you trust the model with your user account or gate calls in `tool.before`.

The plugin registers `read_file`, `edit_file`, `apply_patch`, `exec_command`, `stop_command` and `command_output` when the Controller initializes. You own the sandbox: the plugin starts it but never closes it, so you can share it with Code Mode.

Relative tool paths resolve from the project root. With a sandbox the file tools are confined: they reject paths that resolve outside the root, including through `..` and links; set `tools: { read_file: { confine: false } }` to let the agent read elsewhere. Without a sandbox, absolute paths and paths outside the root are allowed, and a confined file tool needs `exec_command: false`, since an unsandboxed shell can reach any file. When the sandbox sees the project at another path (`DockerSandbox` on Windows uses `/workspace`), the tools accept both forms and report `/workspace/...`.

## 3. Check it works

Ask the agent to read a file and make a small edit, then confirm the change on disk:

```ts
await agent.generate("Read package.json and tell me the package name.");
```

## Configure or disable tools

Set a tool to `false` to remove it. `name` changes the name the model sees.

```ts
const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    apply_patch: false,
    edit_file: { name: "update_file", reconcile: checkEdit },
  },
});
```

To use tools without the plugin, register factories on the Agent. Each takes `sandbox` or `root`, and each key in `tools` is the advertised name:

```ts
import { createEditFile, createReadFile } from "@tessar/workspace";

const agent = new Agent({
  id: "workspace-editor",
  model,
  tools: {
    read_file: createReadFile({ sandbox }),
    edit_file: createEditFile({ sandbox }),
  },
});
```

## The tools

- `read_file` takes `{ path, startLine?, limit? }` and returns `{ text, nextLine }`. A page holds up to 2,000 lines or 50 KiB. Pass `nextLine` as `startLine` to continue; `null` means end of file.
- `edit_file` takes `{ path, edits }` for one existing file. Each `oldText` must match one unique span, and spans must not overlap. An empty `newText` deletes the span.
- `apply_patch` takes `{ patch }` in the `*** Begin Patch` format and returns `{ paths }`. It validates every change before writing and can add and update files in one call.

Writes are atomic per file and keep BOMs and line endings. `apply_patch`, `edit_file` and `exec_command` are exclusive: if the model requests several calls in one turn, each runs alone, so a command never sees a half-written file. `read_file` calls can run together.

## Run commands

`exec_command` is on by default. Set `tools: { exec_command: false }` to remove it with `stop_command` and `command_output`, or pass options:

```ts
const workspace = new WorkspacePlugin({
  sandbox,
  tools: { exec_command: { timeoutMs: 60_000, env: { NODE_ENV: "test" } } },
});
```

The model supplies `command` and a short `reason`, which `tool.before` hooks can read for policy or approval. The result is `{ stdout, stderr, exitCode, truncated }`. A nonzero `exitCode` is a command failure.

Options: `shell` (default `/bin/sh` in a sandbox; on the host `%ComSpec%` or `cmd.exe` on Windows, `/bin/sh` elsewhere), `timeoutMs` (default 30,000; a timeout throws `CommandTimeout`) and `maxOutputBytes` (default 50 KiB, with the last 2,000 lines kept). `truncated` is `true` when output was dropped.

In a sandbox, commands run through `sandbox.spawn` with the sandbox's limits on files, network and secrets; see the [`@tessar/sandbox` README](../../../packages/sandbox/README.md) for what each sandbox allows.

For a dev server or watcher, the model sets `background: true`. The call returns `{ jobId }` at once, the model reads the end of the combined output with `command_output({ jobId })`, and when the command exits the Session gets a message with its exit code, which starts a new turn if the agent is idle. `stop_command({ jobId })` stops a command early. Background commands belong to their Session and are stopped, and their output deleted, when it closes. Limits: `maxBackgroundJobs` (default 8 per Session) and `maxBackgroundOutputBytes` (default 10 MiB per command).

In a sandbox, commands get the sandbox's own environment plus `env`. On the host they get a minimal environment, so host secrets do not leak by default:

- Linux and macOS: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TERM`, `TMPDIR`.
- Windows: `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`.

Add anything else through `env`. Gate calls in a `tool.before` hook if a person should approve them.

## Recover interrupted writes

After a crash, `session.recover({ streamId })` can reconcile an unconfirmed write. Provide `reconcile` on `edit_file` or `apply_patch` (or `reconcileEdit` and `reconcilePatch` on the factories). It returns `completed`, `safeToRetry` or `unknown`; `unknown` cancels the stream and records the uncertain result. The [package README](../../../plugins/workspace/README.md) lists each decision and its exact shape.

## Next steps

- Serve the agent with [the server guide](../docs/server/index.md), and gate commands with a `tool.before` plugin.
- [Persist conversations](../integrations/storage.md) so recovery can find interrupted executions.
