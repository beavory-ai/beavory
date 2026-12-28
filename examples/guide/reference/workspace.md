---
title: Workspace
description: WorkspacePlugin, its file and command tools, recovery callbacks and errors of @beavory/workspace.
---

# Workspace

`@beavory/workspace` gives an Agent tools to read and change files and run commands in one project directory. This page lists the API; [Workspace tools](../plugins/workspace-tools/index.md) in the plugin guides explains how to use it safely.

## Usage example

```ts
import { Controller } from "@beavory/core";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new DockerSandbox({ root: process.cwd() });
const controller = new Controller({ id: "workspace", agent, plugins: [new WorkspacePlugin({ sandbox })] });
await controller.initialize();
// ...
await controller.dispose();
await sandbox.close();
```

## new WorkspacePlugin()

```ts
new WorkspacePlugin(options: WorkspaceOptions)
```

Registers the [tools](#tools) below. Initialization starts a sandbox passed as an object; closing it is up to you.

| `WorkspaceOptions` field | Type | Description |
| --- | --- | --- |
| `root` | `string` | Runs every tool on the host, with your application's permissions. |
| `sandbox` | [`Sandbox`](sandbox.md) or `({ scope }) => Sandbox` | Runs commands in this sandbox; file tools work on its `hostRoot`, or through its `files` when its `location` is `"remote"`. A function gives each Session scope, such as a user, its own sandbox: it is called on the first tool call, and the plugin closes the sandbox with the last Session that used it. Reading a field the scope lacks throws. It cannot be combined with `reconcile`. |
| `tools` | object | Options per tool, by its default name. |

Set exactly one of `root` and `sandbox`. In `tools`, `false` disables a tool (`exec_command: false` also removes `stop_command` and `command_output`) and `name` renames it for the model:

| Tool | Options besides `name` |
| --- | --- |
| `read_file` | `confine` |
| `edit_file` | `confine`, `reconcile` (as `reconcileEdit` of [`createEditFile()`](#createeditfile)) |
| `apply_patch` | `confine`, `reconcile` (as `reconcilePatch` of [`createApplyPatch()`](#createapplypatch)) |
| `exec_command` | `shell`, `timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `env`, `maxBackgroundJobs` (default 8 per Session), `maxBackgroundOutputBytes` (default 10 MiB per command) |
| `stop_command`, `command_output` | none |

`confine` rejects paths that resolve outside the root, including through links. It is on by default with a sandbox and off without one. A confined file tool beside `exec_command` needs a sandbox.

## Tools

| Tool | Input | Output |
| --- | --- | --- |
| `read_file` | `{ path, startLine?, limit? }` | `{ text, nextLine }`; `nextLine` is `null` at the end of the file. A page holds up to 2,000 lines or 50 KiB. |
| `edit_file` | `{ path, edits: { oldText, newText }[] }` | A text that confirms the edit. Each `oldText` must match exactly one place. |
| `apply_patch` | `{ patch }` | `{ paths }`, the files it changed. |
| `exec_command` | `{ command, reason, timeoutSeconds?, background? }` | `{ stdout, stderr, exitCode, truncated }`, or `{ jobId }` with `background: true`. |
| `command_output` | `{ jobId }` | `{ output, truncated, running, exitCode }` |
| `stop_command` | `{ jobId }` | `{ stopped }` |

`exec_command` reports `{ stream: "stdout" | "stderr", text }` as `tool.progress`. Background commands need the plugin and a Session.

## createReadFile()

```ts
createReadFile(location: { root?: string; sandbox?: Sandbox; confine?: boolean }): Tool
```

The `read_file` tool for `Agent.tools`, without the plugin. Like every factory below, it takes exactly one of `root` and `sandbox`.

## createEditFile()

```ts
createEditFile(options: EditFileOptions): Tool
```

The `edit_file` tool. `EditFileOptions` adds `reconcileEdit` to the location. It is called when a run is recovered after a crash during an edit, with `{ toolExecutionId, path, edits }`, and returns an `EditRecoveryDecision`:

| Decision | Meaning |
| --- | --- |
| `"completed"` | The edit was applied. The run continues. |
| `"safeToRetry"` | The edit can safely run again. |
| `"unknown"` | The outcome is uncertain. The run is closed. This is the result without a callback. |

## createApplyPatch()

```ts
createApplyPatch(options: ApplyPatchOptions): Tool
```

The `apply_patch` tool. `ApplyPatchOptions` adds `reconcilePatch`, called with `{ toolExecutionId, patch }`. It returns a `PatchRecoveryDecision`: `{ status: "completed", paths }` with every path of the patch, `{ status: "safeToRetry" }` or `{ status: "unknown" }`.

## createExecCommand()

```ts
createExecCommand(options: ExecCommandOptions): Tool
```

The `exec_command` tool, without background commands. With a sandbox it starts the sandbox on the first command.

| `ExecCommandOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `root` or `sandbox` (required) | `string` or `Sandbox` | | Where commands run. Set exactly one. |
| `shell` | `string` | `/bin/sh`; on a Windows host `%ComSpec%` | The shell that runs the command. |
| `timeoutMs` | `number` | `120000` | How long a command may run when the model sets no `timeoutSeconds`. A stopped command returns its output so far with `exitCode` 124. |
| `maxTimeoutMs` | `number` | `600000`, or `timeoutMs` when longer | The most the model may ask for with `timeoutSeconds`. |
| `maxOutputBytes` | `number` | 50 KiB | Output kept, from the end. At most 2,000 lines are kept too. |
| `env` | `Record<string, string>` | none | Extra variables. On the host, commands inherit only basic variables such as `PATH` and `HOME`. |

## Errors

Errors are `BeavoryWorkspaceError`, a [`BeavoryError`](errors.md).

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Bad options, such as both `root` and `sandbox`. |
| `InvalidPath` | A path that is not allowed or not a regular file. |
| `InvalidRead`, `InvalidEdit`, `InvalidPatch` | The tool's input does not fit the file. |
| `PatchWriteFailed` | Writing failed partway through a patch; the error names the paths already written. |
| `InvalidCommand` | An empty command or `reason`, or a command with a NUL byte. |
| `BackgroundUnavailable` | A background command without a Session. |
| `TooManyBackgroundCommands` | More than `maxBackgroundJobs` in one Session. |
| `UnknownBackgroundCommand` | A `jobId` the Session does not have. |

## Related

- [Workspace tools guide](../plugins/workspace-tools/index.md)
- [Sandbox](sandbox.md)
