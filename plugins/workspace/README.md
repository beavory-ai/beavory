# @beavory/workspace

Give an agent tools to read and edit a project and run shell commands in it.

> **Without a sandbox, every tool runs on the host with your application's
> operating-system permissions.** `new WorkspacePlugin({ root })` enables
> `exec_command` by default, so the model can run any command your user can,
> and the file tools accept paths outside `root`. Pass a sandbox from
> [`@beavory/sandbox`](../../packages/sandbox/README.md) to contain commands, or
> disable `exec_command` and gate calls with `tool.before`.

| Sandbox | Runs on | Isolation |
| --- | --- | --- |
| `LocalSandbox` | Linux (bubblewrap), macOS (`sandbox-exec`) | process |
| `DockerSandbox` | any OS with a running Docker Engine (Docker Desktop on Windows) | container |
| none (`{ root }`) | any OS | none: host permissions |

Install with `npm install @beavory/workspace`, plus `@beavory/sandbox` if you use
a sandbox. The file tools are pure TypeScript on `node:fs`; the package has no
native addon or platform-specific build.

## Controller plugin

Pass exactly one of `root` or `sandbox`.

```ts
import { Agent, Controller } from "@beavory/core";
import { LocalSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new LocalSandbox({ root: process.cwd() });
const agent = new Agent({ id: "workspace-editor", model });
const controller = new Controller({
  id: "workspace",
  agent,
  plugins: [new WorkspacePlugin({ sandbox })],
});

await controller.initialize();
// ...
await controller.dispose();
await sandbox.close();
```

Or, with no isolation (see the warning above):

```ts
const workspace = new WorkspacePlugin({ root: process.cwd() });
```

The plugin registers `apply_patch`, `edit_file`, `read_file`, `exec_command`,
`stop_command` and `command_output` during Controller initialization. With a
sandbox, initialization also awaits `sandbox.start()`, so an unavailable sandbox
(for example Docker Engine not running) fails `controller.initialize()` instead
of the first command. The plugin never closes the sandbox: you own it, and one
sandbox can be shared with other plugins such as Code Mode. Every Session works
in the sandbox you pass. To serve several users, pass a function instead:
`sandbox: ({ scope }) => new DockerSandbox({ name: String(scope.userId) })` gives
each Session scope a sandbox of its own, started by its first tool call and
closed by the plugin with the last Session that used it. A scope without the
field fails the call.

| Setting | Without a sandbox | With a sandbox |
| --- | --- | --- |
| Tools registered | all six | all six |
| Commands run | on the host, from `root`, with host permissions | through `sandbox.spawn`, from `sandbox.root` |
| Default shell | `%ComSpec%` (or `cmd.exe`) on Windows, `/bin/sh` elsewhere | `/bin/sh`, resolved in the sandbox |
| Command environment | basic host variables plus `env` | the sandbox's environment plus `env` |
| File tools work on | `root` | `sandbox.hostRoot`, or `sandbox.files` when its `location` is `"remote"` |
| `confine` on file tools | `false` | `true` |

Set per-tool options in `tools`:

```ts
const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    apply_patch: false,
    edit_file: { name: "update_file", reconcile: checkEdit },
    exec_command: { timeoutMs: 60_000 },
  },
});
```

Set a tool to `false` to disable it; `exec_command: false` also removes
`stop_command` and `command_output`. `exec_command` also accepts `true` for its
defaults. Any value other than `true`, `false` or an options object, such as
`null`, throws `InvalidConfiguration`. `name` changes the name advertised to the
model. `reconcile` takes the callback for that tool. Tools omitted from
`tools` use their original names and default settings.

The package declares the six tools in core's `ToolMap` under their default
names, so a typed Agent's state, `tool.progress` and `tool.end` events and
tool records carry each tool's output type (and `exec_command`'s progress type)
with no code in your application. A renamed tool still runs, but the types list
it under its default name.

## Paths and `confine`

Relative paths start from the workspace root. With `confine` on, a file tool
rejects any path that resolves outside the root, including through `..`, a
symbolic link or a junction. Each tool is set on its own, so an agent can write
only inside the root and still read elsewhere:

```ts
const workspace = new WorkspacePlugin({ sandbox, tools: { read_file: { confine: false } } });
```

Without a sandbox, `confine` is off and the file tools accept absolute paths
and paths outside `root`. A shell command can open any file the host user can,
so the plugin refuses a confined file tool beside `exec_command` unless you pass
a sandbox (or disable `exec_command`).

A sandbox's `denyRead` list and its default secret list (`~/.ssh`, `.env*` at
the top of the root, ...) apply to commands only. The file tools are bounded by
`confine`, that is by the root: they can read and edit any file under it,
including `.env`. Disable `read_file` or check paths in `tool.before` if the
model must not see such files.

`confine` checks paths, then opens them by path. A command running at the same
time can swap a directory under the root for a symlink in between, so `confine`
is not a hard boundary against hostile commands
([TD-010](../../docs/technical-debt.md#td-010--race-free-workspace-file-confinement)).

With `DockerSandbox`, a top-level `.env*` file that appears after the sandbox
started, or a hidden one that is replaced, makes every later `exec_command`
(and Code Mode's `codemode`) fail with `SandboxRestartRequired`. The model can
cause this itself: `cp .env.example .env`, or `apply_patch` or `edit_file`
creating or rewriting any `.env*` file such as `.env.example`. The plugins hold
the sandbox and `close()` is final, so recovering means closing the sandbox and
building a new sandbox, new plugins and a new Controller. Create the `.env*`
files the project needs before starting, or use `LocalSandbox`, which hides new
files without a restart.

With a sandbox that has files of its own (`DockerSandbox` with `name`), file
tools go through `sandbox.files`, and paths resolve as on a Linux host.
Otherwise they run on the host against `sandbox.hostRoot`. When the sandbox
sees the project at another path, as `DockerSandbox` does on Windows
(`/workspace`), the tools accept both `/workspace/src/a.ts` and the Windows
path under `hostRoot`, and report paths, including in errors, in the
`/workspace` form that commands see. Translation happens before the `confine`
check, so `/workspace/../x` is still outside the root.

## Standalone Agent

Register the factories you need through `Agent.tools`. Each takes exactly one of
`root` or `sandbox`, with the same defaults as the plugin.

```ts
import { Agent } from "@beavory/core";
import { createEditFile, createReadFile } from "@beavory/workspace";

const agent = new Agent({
  id: "workspace-editor",
  model,
  tools: {
    read_file: createReadFile({ sandbox }),
    edit_file: createEditFile({ sandbox }),
  },
});
```

Each key in `Agent.tools` is the name advertised to the model. For example,
`tools: { update_file: createEditFile({ root, reconcileEdit: checkEdit }) }`
registers the edit tool under `update_file` with a recovery callback. The file
factories do not start a local sandbox (they only need `hostRoot`);
`createExecCommand({ sandbox })` starts it on the first command.

## `exec_command`

Run a shell command in the workspace root and wait for it to exit. The model
supplies `command` and a brief `reason`. The reason is available to `tool.before`
for policy and approvals.

```json
{ "command": "pnpm test", "reason": "Verify the changes to the order tests" }
```

The result contains `stdout`, `stderr`, `exitCode` and `truncated`. A nonzero
`exitCode` reports command failure. If a signal ended the command, `exitCode`
is `null` on the host; in a sandbox it is 128 plus the signal number. A command
stopped by the timeout reports 124 with its output so far, and a note at the end
of `stderr`. The tool
keeps the last 2,000 lines or 50 KiB across both streams by default, whichever
limit is reached first. It drains all output from the child process and sets
`truncated` to `true` when it drops output. It favors complete lines and keeps
a partial tail if no complete line fits. Output is decoded as UTF-8.

While the command runs, the tool reports its output as it arrives through
`context.progress()` (core's `tool.progress` event), as
`{ stream: "stdout" | "stderr", text }`. Reads are gathered and sent once they
reach 8 KiB or after 100 ms, and a character cut between reads arrives whole. Progress covers only the first `maxOutputBytes` of output per call, the
most the result keeps, so a large output cannot flood a stream consumer; after
that, output reaches only the result, which then has `truncated: true`. The
result is unchanged. A background command reports no progress.

Set `shell` to select a different executable (see the defaults table),
`timeoutMs` to set the execution deadline (default 120,000 ms), `maxTimeoutMs`
for the most the model may ask for with `timeoutSeconds` (default 600,000 ms),
and `maxOutputBytes` to change the shared byte cap. An abort uses the supplied `AbortSignal` reason. When the
command exits, times out or is aborted, the processes it started are stopped
with it: through the sandbox's `kill()`, or on macOS and Linux hosts through
the command's process group, so background processes (`cmd &`, `nohup`) do not
outlive the call. The call returns when the command exits: output that a
background process still holds open is read for at most half a second more,
then dropped.

```ts
// Register only this tool on an Agent.
const tools = { exec_command: createExecCommand({ sandbox, timeoutMs: 60_000 }) };
```

`apply_patch`, `edit_file` and `exec_command` are exclusive tools: when the
model requests several calls in one turn, each of them runs alone, so a command
never observes a half-written file. `read_file` calls can run together.
Without a sandbox, commands run with the host application's operating-system
permissions and inherit only these host variables, so host secrets do not leak
by default:

- Linux and macOS: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`,
  `LC_ALL`, `TERM`, `TMPDIR`.
- Windows: `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`,
  `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE`, `HOMEPATH`.

In a sandbox they get the sandbox's own environment. Pass `env` to add variables, for example
`env: { NODE_ENV: "test" }`. Use `tool.before` for policy and approval.

### Background commands

With `WorkspacePlugin`, the model can also set `background: true` to start a
long-running command, such as a dev server or a watcher, without waiting for it:

```json
{ "command": "pnpm dev", "reason": "Serve the app while I test it", "background": true }
```

The call returns at once with `{ jobId }`. The plugin also registers
`command_output`, which takes a `jobId` and returns
`{ output, truncated, running, exitCode }`: the end of stdout and stderr
together, kept with the same limits as `exec_command`, and whether the command
is still running. When the command exits, the plugin adds a message to the
Session with the `jobId` and the exit code, naming `command_output`, which
starts a new turn if the agent is idle. `stop_command` takes a `jobId` and
stops that command and the processes it started. Stopping a command does not
send that message. Stopping waits at most 2 seconds for the command's output
to end: a process that left the command's process group (or, on Windows,
outlived its shell) may survive and is no longer read.

Background commands belong to the Session that started them. A Session can only
stop its own commands. When the Session closes, or the Controller shuts down,
its commands are stopped and their output is deleted. The timeout does not
apply to them. Set `maxBackgroundJobs` (default 8 per Session) and
`maxBackgroundOutputBytes` (default 10 MiB per command, after which the log the
plugin keeps in the host's temporary directory, outside any sandbox, is truncated) beside the other
`exec_command` options. Rename the other tools with `tools.stop_command: { name }`
and `tools.command_output: { name }`.
Background commands need a Session: `createExecCommand` used alone offers no
`background` argument, and a background call made without a Session, such as
through `agent.generate()`, fails with `BackgroundUnavailable`.

## `read_file`

Read a UTF-8 text file using a `path` (relative to `root`, or absolute) and optional
`startLine` and `limit`. Line numbers start at 1. Each page returns up to
2,000 lines or 50 KiB of text, whichever comes first. Set `limit` to read
fewer lines.

```json
{ "path": "src/orders.ts", "startLine": 40, "limit": 20 }
```

The result is `{ text, nextLine }`. `text` preserves LF and CRLF line endings.
Pass `nextLine` as `startLine` to read again. A `null` value marks EOF.
Each page ends at a complete line.
If the first requested line exceeds 50 KiB, the tool reports `InvalidRead`
with its line number. The reader scans incrementally, checks cancellation
between reads and allows concurrent readers.

## `apply_patch`

The tool accepts `{ patch: string }` and returns `{ paths: string[] }` containing the paths it changed. For example, an Agent can update a file and create a test in the same call.

```diff
*** Begin Patch
*** Update File: src/orders.ts
@@
-const status = "pending";
+const status = "paid";
*** Add File: test/orders.test.ts
+import "../src/orders.js";
*** End Patch
```

Use paths relative to `root`, or absolute paths. A new file can create missing parent directories. An update matches exact text using the unchanged context lines (prefixed by a space) and the removed lines. Hunks are ordered within a file. The tool checks all changes before writing and reports missing or ambiguous context. It preserves the existing file's UTF-8 BOM and line endings.

The OpenAI adapter sends `apply_patch` as a Beavory function tool.

### Recover an interrupted patch

Set `tools.apply_patch.reconcile` on `WorkspacePlugin` or pass
`reconcilePatch` to `createApplyPatch`. On recovery,
Beavory validates the patch targets in the workspace and calls the callback
with the original `patch`, the `toolExecutionId` and the `scope` of the Session. The callback can return one
of three decisions.

| Decision | Result |
| --- | --- |
| `{ status: "completed", paths }` | The application confirmed every change. Provide every path as it appears in the patch, using `/` (in the `/workspace` form when the sandbox sees the project at another path). Beavory restores the tool result in patch order and continues the original stream. |
| `{ status: "safeToRetry" }` | The application verified that the whole original patch can run again safely. Beavory runs it once and continues the stream. |
| `{ status: "unknown" }` | The outcome is uncertain, including a partially applied patch. Beavory closes the old stream and records the uncertain result. |

```ts
import { createApplyPatch, type PatchRecoveryDecision } from "@beavory/workspace";

const decisions = new Map<string, PatchRecoveryDecision>();
const applyPatch = createApplyPatch({
  root,
  reconcilePatch: ({ toolExecutionId }) =>
    decisions.get(toolExecutionId) ?? { status: "unknown" },
});
```

An incomplete path list leaves recovery unknown. Normal tool calls record their
existing `toolExecutionId` as the recovery key.

## `edit_file`

`edit_file` accepts `{ path, edits }` for one existing file. Each `oldText` must match a unique span of the original text, and the spans must be disjoint. Use an empty `newText` to remove a span. Matching treats LF and CRLF alike and preserves the BOM and the original bytes outside the replacement spans. The input follows [Pi's edit tool](https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/src/core/tools/edit.ts).

```json
{
  "path": "src/orders.ts",
  "edits": [{ "oldText": "status = 'pending'", "newText": "status = 'paid'" }]
}
```

Each file change is published atomically. File creation uses a hard link in the target directory; on filesystems without hard links (FAT, exFAT, some network shares) it creates the file exclusively and writes it in place, so a reader may briefly see it partly written. If an I/O failure occurs partway through a multi-file patch, the error includes the paths already written. Tools configured with the same workspace path share a write queue within a process. Coordinate access with any other writers.

An edited file keeps its permission bits. On Windows that means only the read-only attribute: Node cannot set other file attributes, so an edit clears hidden or system on the replaced file.

The tools check the execution's abort signal immediately before each atomic
file publication. Files published earlier in the patch remain applied.

### Recover an interrupted edit

When the application restores a persisted Session and calls
`session.recover({ streamId })`, it can reconcile an unconfirmed `edit_file`
call through `tools.edit_file.reconcile` on `WorkspacePlugin` or
`reconcileEdit` on `createEditFile`. The callback receives the existing
`toolExecutionId`, a validated `path`, the requested
`edits` and the `scope` of the Session. It returns one of these decisions.

| Decision | Meaning |
| --- | --- |
| `completed` | The application verified that the edit was applied. Beavory restores the result and continues the original stream. |
| `safeToRetry` | The application verified that the original edit can safely run again. Beavory retries with the original arguments and continues the stream. |
| `unknown` | Beavory cancels the stream and records that the edit may already have been applied. The next message can start a new stream on the same Thread. |

To continue the original stream, a CLI can ask the user to inspect the file before calling `recover()`. Store the confirmed decision by `toolExecutionId`.

```ts
import { WorkspacePlugin, type EditRecoveryDecision } from "@beavory/workspace";

const decisions = new Map<string, EditRecoveryDecision>();
const workspace = new WorkspacePlugin({
  root,
  tools: {
    edit_file: {
      reconcile: ({ toolExecutionId }) => decisions.get(toolExecutionId) ?? "unknown",
    },
  },
});

// When the application verifies the interrupted edit:
decisions.set(toolExecutionId, "completed");
await session.recover({ streamId });
```

The application can also page through `thread.listToolExecutions({ status: "interrupted" })` and match the record's `streamId`. The original workspace must still be accessible when recovery runs. The callback runs when Beavory reconciles an interrupted edit. Regular edits reuse the existing checkpoint's idempotency key field. An unresolved edit remains `unknown` when the callback is omitted or the file can no longer be verified.
