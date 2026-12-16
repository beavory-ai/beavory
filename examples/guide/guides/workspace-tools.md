---
title: Give an agent workspace tools
description: Let an agent read and edit project files and, if you opt in, run shell commands with @tessar/workspace.
---

# Give an agent workspace tools

Goal: let an agent work inside a local project directory.

Prerequisites: an Agent and Controller from the [quick start](../getting-started/quick-start.md). Read [Tools](../concepts/tools.md) for results, exclusive tools and recovery, and [Plugins and hooks](../concepts/plugins-and-hooks.md) for `tool.before`.

## 1. Install

```sh
npm install @tessar/workspace
```

The release includes prebuilt native addons for x64 and arm64 on Windows, macOS and Linux (glibc 2.35 or newer). Building from source needs Rust.

## 2. Register the plugin

```ts
import { Agent, Controller } from "@tessar/core";
import { WorkspacePlugin } from "@tessar/workspace";

const agent = new Agent({ id: "workspace-editor", model });
const controller = new Controller({
  id: "workspace",
  agent,
  plugins: [new WorkspacePlugin(process.cwd())],
});

await controller.initialize();
```

Relative tool paths resolve from the root you pass; absolute paths and paths outside it are allowed. Set `confine: true` on a tool, for example `tools: { edit_file: { confine: true }, apply_patch: { confine: true } }`, to make it reject paths that resolve outside the root, including through links; leaving `read_file` open lets the agent read elsewhere while writing only inside the root. A confined tool can sit beside `exec_command` only with its `sandbox` option, since an unsandboxed shell can reach any file. The plugin registers `read_file`, `edit_file` and `apply_patch` when the Controller initializes.

## 3. Check it works

Ask the agent to read a file and make a small edit, then confirm the change on disk:

```ts
await agent.generate("Read package.json and tell me the package name.");
```

## Configure or disable tools

Set a tool to `false` to remove it. `name` changes the name the model sees.

```ts
const workspace = new WorkspacePlugin(root, {
  tools: {
    apply_patch: false,
    edit_file: { name: "update_file", reconcile: checkEdit },
  },
});
```

To use tools without the plugin, register factories on the Agent. Each key in `tools` is the advertised name:

```ts
import { createEditFile, createReadFile } from "@tessar/workspace";

const agent = new Agent({
  id: "workspace-editor",
  model,
  tools: {
    read_file: createReadFile({ root: process.cwd() }),
    edit_file: createEditFile({ root: process.cwd() }),
  },
});
```

## The tools

- `read_file` takes `{ path, startLine?, limit? }` and returns `{ text, nextLine }`. A page holds up to 2,000 lines or 50 KiB. Pass `nextLine` as `startLine` to continue; `null` means end of file.
- `edit_file` takes `{ path, edits }` for one existing file. Each `oldText` must match one unique span, and spans must not overlap. An empty `newText` deletes the span.
- `apply_patch` takes `{ patch }` in the `*** Begin Patch` format and returns `{ paths }`. It validates every change before writing and can add and update files in one call.

Writes are atomic per file and keep BOMs and line endings. `apply_patch`, `edit_file` and `exec_command` are exclusive: if the model requests several calls in one turn, each runs alone, so a command never sees a half-written file. `read_file` calls can run together.

## Run commands (opt-in)

`exec_command` is off unless you enable it, because commands run with your operating-system permissions:

```ts
const workspace = new WorkspacePlugin(root, {
  tools: { exec_command: true },
});

// or with options
const tuned = new WorkspacePlugin(root, {
  tools: { exec_command: { timeoutMs: 60_000, env: { NODE_ENV: "test" } } },
});
```

The model supplies `command` and a short `reason`, which `tool.before` hooks can read for policy or approval. The result is `{ stdout, stderr, exitCode, truncated }`. A nonzero `exitCode` is a command failure, and `null` means a signal ended it.

Options: `shell` (default `%ComSpec%` or `cmd.exe` on Windows, `/bin/sh` elsewhere), `timeoutMs` (default 30,000; a timeout throws `CommandTimeout`) and `maxOutputBytes` (default 50 KiB, with the last 2,000 lines kept). `truncated` is `true` when output was dropped.

Set `sandbox: true`, or `sandbox: { allowedDomains, denyRead }`, to run commands under bubblewrap on Linux or `sandbox-exec` on macOS: writes are limited to the root and the temporary directory, credential files such as `~/.ssh` and `.env` read as empty, and the network is off except for allowed domains reached through the tool's HTTP proxy. Windows has no sandbox and rejects the option.

For a dev server or watcher, the model sets `background: true`. The call returns `{ jobId, outputPath }` at once, the model reads the combined output with `read_file`, and when the command exits the Session gets a message with its exit code, which starts a new turn if the agent is idle. `stop_command({ jobId })` stops a command early. Background commands belong to their Session and are stopped, and their output deleted, when it closes. Limits: `maxBackgroundJobs` (default 8 per Session) and `maxBackgroundOutputBytes` (default 10 MiB per command).

The command gets a minimal environment, so host secrets do not leak by default:

- Linux and macOS: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TERM`, `TMPDIR`.
- Windows: `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`.

Add anything else through `env`. Gate calls in a `tool.before` hook if a person should approve them.

## Recover interrupted writes

After a crash, `session.recover({ streamId })` can reconcile an unconfirmed write. Provide `reconcile` on `edit_file` or `apply_patch` (or `reconcileEdit` and `reconcilePatch` on the factories). It returns `completed`, `safeToRetry` or `unknown`; `unknown` cancels the stream and records the uncertain result. The [package README](../../../plugins/workspace/README.md) lists each decision and its exact shape.

## Next steps

- Serve the agent with [the server guide](server.md), and gate commands with a `tool.before` plugin.
- [Persist conversations](storage.md) so recovery can find interrupted executions.
