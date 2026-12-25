---
title: Workspace tools
description: Let an agent read and edit project files and run shell commands with @beavory/workspace. Choose between a sandbox and the host, configure each tool, gate calls, run background commands and recover interrupted edits.
---

# Workspace tools

`@beavory/workspace` gives an agent the tools a coding agent needs in a project directory: `read_file`, `edit_file` and `apply_patch` to work with files, and `exec_command` to run shell commands, with `command_output` and `stop_command` for commands that keep running in the background. `WorkspacePlugin` registers all six on a [Controller](../docs/controller.md).

Where those tools act is your most important decision. With a [sandbox](sandbox.md), commands run isolated from the rest of your machine and the file tools stay inside the project. With only a `root` directory, every tool runs on your machine with your operating-system permissions.

## Quickstart

Install the plugin, and the sandbox package if you will use one:

```sh
npm install @beavory/workspace @beavory/sandbox
```

Save this as `workspace.ts`. A scripted model makes the calls a real model would make, so it runs on any operating system without an API key:

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Controller, type JsonObject } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { WorkspacePlugin } from "@beavory/workspace";

// A fresh project directory for the agent to work in.
const root = mkdtempSync(join(tmpdir(), "workspace-demo-"));

// The scripted model makes the calls a real model would make.
const call = (name: string, input: JsonObject) => ({ toolCalls: [{ name, input }] });
const model = new MockModel([
  call("apply_patch", {
    patch: [
      "*** Begin Patch",
      "*** Add File: hello.mjs",
      "+console.log(\"Hello from the workspace\");",
      "*** End Patch",
    ].join("\n"),
  }),
  call("exec_command", { command: "node hello.mjs", reason: "Check that the new script runs" }),
  { text: "I created hello.mjs and ran it." },
]);

const agent = new Agent({ id: "workspace-editor", model });
const controller = new Controller({
  id: "workspace-demo",
  agent,
  plugins: [new WorkspacePlugin({ root })],
});

try {
  await controller.initialize();
  const result = await agent.generate("Create hello.mjs that prints a greeting, then run it.");
  if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
  for (const message of result.messages)
    if (message.role === "tool") console.log(JSON.stringify(message.content[0]));
} finally {
  await controller.dispose();
}
```

Run `node workspace.ts`. It prints the two tool results the model received:

```text
{"type":"data","data":{"paths":["hello.mjs"]}}
{"type":"data","data":{"stdout":"Hello from the workspace\n","stderr":"","truncated":false,"exitCode":0}}
```

What happened:

1. `controller.initialize()` ran the plugin's `setup()`, which registered `apply_patch`, `edit_file`, `read_file`, `exec_command`, `stop_command` and `command_output`. The model sees all six in every request.
2. The model called `apply_patch`. The tool checked the patch, created `hello.mjs` in the project directory and returned the paths it wrote.
3. The model called `exec_command`. The command ran on the host, from the project directory, and the tool waited for it to exit before returning its output and exit code.
4. The model answered with text and the run ended.

This example uses `{ root }`, so the command ran with your permissions. That is safe here only because the script is fixed. With a real model, pass a sandbox, as the next section explains.

## When to use a sandbox

`WorkspacePlugin` takes exactly one of `sandbox` or `root`. Passing both or neither throws `InvalidConfiguration`.

```ts
import { LocalSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new LocalSandbox({ root: process.cwd() });
const workspace = new WorkspacePlugin({ sandbox });
```

| | `{ sandbox }` | `{ root }` | `{ root }` with `exec_command: false` |
| --- | --- | --- | --- |
| Commands run | Inside the sandbox, from its root | On the host, from `root`, with your permissions | Not available |
| Commands reach | The project, allowed hosts, nothing secret | Anything your user can: every file, the network, your credentials | |
| File tools work on | The sandbox's project directory on the host | `root` | `root` |
| File tools confined to the project | Yes, by default | No, by default | No, by default; you may turn it on |
| Use it when | The model writes the commands. This is the normal case. | You trust the model with your user account, or each call is approved | The agent only reads and edits files |

`LocalSandbox` runs on Linux and macOS; on Windows use `DockerSandbox`. [Sandbox](sandbox.md) explains how each one isolates commands and how to pick.

You own the sandbox. The plugin calls `sandbox.start()` during `controller.initialize()`, so a sandbox that cannot start fails initialization instead of the first command, but it never closes the sandbox. Close it yourself after `controller.dispose()`. This lets one sandbox serve both Workspace and [Code Mode](code-mode.md).

## Where the tools can reach

File tools take paths from the model. Relative paths start at the project root. Absolute paths and backslashes are accepted, and backslashes become `/`.

Each file tool has a `confine` setting. When it is on, the tool resolves the path, including `..`, symbolic links and Windows junctions, and rejects anything that ends up outside the root with `InvalidPath`. The default follows the setup:

- **With a sandbox, `confine` is on.** Commands are contained, so file tools are too. Otherwise the model could ask `read_file` for a file the sandbox hides from commands.
- **With `{ root }`, `confine` is off.** An unsandboxed `exec_command` can already open any file your user can, so confining the file tools would suggest a boundary that does not exist. For the same reason the plugin refuses a confined file tool beside `exec_command` without a sandbox: you must turn off `exec_command` first.

```ts
import { WorkspacePlugin } from "@beavory/workspace";

// Read and edit only inside the project, with no shell at all.
const filesOnly = new WorkspacePlugin({
  root: process.cwd(),
  tools: {
    exec_command: false,
    read_file: { confine: true },
    edit_file: { confine: true },
    apply_patch: { confine: true },
  },
});
```

`confine` is set per tool, so with a sandbox you can let the agent read reference files elsewhere while it still writes only inside the project: `tools: { read_file: { confine: false } }`.

Keep in mind:

- **File tools ignore the sandbox's `denyRead`.** They run on the host and can read and edit any file under the root, `.env` included. `denyRead` and the default secret list hide files from commands only. To keep `.env` from the model, turn off `read_file` or deny such paths in a `tool.before` hook, as shown in [Gate tool calls](#gate-tool-calls).
- **`confine` checks the path, then opens it.** A command running at the same time, such as a background command, could swap a directory for a link in between. Treat `confine` as a guard against mistakes, not a hard boundary against a hostile command.
- **Paths are translated for Docker on Windows.** `DockerSandbox` on Windows mounts the project at `/workspace`. The file tools accept both `/workspace/src/a.ts` and the Windows path, and report paths, also in errors, in the `/workspace` form that commands see. Translation happens before the `confine` check, so `/workspace/../x` is still outside the root.

## Read files

`read_file` takes `{ path, startLine?, limit? }` and returns `{ text, nextLine }`:

```json
{ "path": "src/orders.ts", "startLine": 40, "limit": 20 }
```

A page holds at most 2,000 lines or 50 KiB, whichever comes first, and always ends at a complete line. `limit` can only lower the line count. Line endings are kept as they are in the file. When the file has more lines, `nextLine` is the line to pass as `startLine` next; at the end of the file it is `null`. The tool description tells the model this, so it pages through long files by itself. Reading the next page of a large file seeks to where the last page stopped instead of scanning from the start.

`read_file` reads UTF-8 text only. A binary file, a PDF or a file containing NUL bytes fails with `InvalidRead`, and so does a single line longer than 50 KiB, with its line number. Several `read_file` calls in one turn run at the same time.

## Edit one file

`edit_file` takes a path and a list of replacements for one existing file:

```json
{
  "path": "src/orders.ts",
  "edits": [
    { "oldText": "const status = \"pending\";", "newText": "const status = \"paid\";" },
    { "oldText": "// TODO: remove\n", "newText": "" }
  ]
}
```

Every `oldText` is matched against the original file, not against the result of earlier replacements, so the order of edits does not matter. The rules the tool enforces:

- Each `oldText` must appear exactly once. Not found fails with `Edit 1 text was not found`; found twice fails with `Edit 1 text is ambiguous`. The model can retry with more surrounding text to make the match unique.
- Spans must not overlap. An empty `newText` deletes the span.
- An edit that changes nothing fails with `No changes made`.
- Matching treats LF and CRLF alike, and replacements use the file's own line endings. A byte order mark and every byte outside the replaced spans stay as they were.
- The file must exist. Use `apply_patch` to create files.

## Create and change several files

`apply_patch` takes one `patch` string that can create files and update existing ones in a single call, and returns `{ paths }`, the files it wrote:

```text
*** Begin Patch
*** Update File: src/orders.ts
@@
 export function settle(order) {
-  order.status = "pending";
+  order.status = "paid";
 }
*** Add File: test/orders.test.ts
+import { settle } from "../src/orders.js";
*** End Patch
```

- `*** Add File: <path>` creates a file from the `+` lines that follow. Missing parent directories are created. The file must not exist yet.
- `*** Update File: <path>` changes an existing file with one or more `@@` hunks. In a hunk, lines starting with a space are unchanged context, `-` lines are removed and `+` lines are added. Context and removed lines must match the file exactly and in one place only; otherwise the patch fails with `Patch context was not found` or `Patch context is ambiguous`. Hunks apply in order, top to bottom.
- A patch cannot name the same file twice, or a file and a path inside it.

The tool reads and checks every change before it writes anything, so a mistake in the third file leaves the first two untouched. If a disk error stops it after some files were written, it fails with `PatchWriteFailed` and the message names the files already written, so the model knows what changed.

### Choosing between edit_file and apply_patch

| | `edit_file` | `apply_patch` |
| --- | --- | --- |
| Files per call | One existing file | Several, new and existing |
| How a change is located | Unique text anywhere in the file | Exact context lines around the change |
| Creates files | No | Yes, with parent directories |
| Suits models that | Quote the text they replace | Write diffs in the `*** Begin Patch` format |

Both are on by default. Turn one off if your model handles the other better.

## What the model sees when a file tool fails

A failing file tool does not end the run. The model receives the error message as the tool result, such as `Tool failed: Edit 1 text was not found: src/orders.ts`, and can try again. The error codes, on `BeavoryWorkspaceError`, are `InvalidPath`, `InvalidRead`, `InvalidEdit`, `InvalidPatch` and `PatchWriteFailed`. Disk errors keep their code (`ENOENT`, `EACCES`, `ENOSPC` and similar) and lose the host path Node adds to the message. With a sandbox whose project path differs on the host, paths in messages use the sandbox form.

## How writes stay consistent

Each file is written to a temporary file next to it and then moved into place, so other programs never see a half-written file. A new file is published with a hard link, so it cannot replace a file created at the same moment. On filesystems without hard links (FAT, exFAT, some network shares) a new file is created exclusively and written in place, so a reader may briefly see it partly written. An edited file keeps its permission bits. On Windows that means only the read-only attribute: an edit clears the hidden and system attributes.

Writes are also ordered:

- `apply_patch`, `edit_file` and `exec_command` are **exclusive** tools. When the model asks for several calls in one turn, each of these runs alone, so a command never sees a file in the middle of an edit, and two edits never interleave. `read_file` calls run together.
- All write tools that use the same project directory share one write queue in your process, even across Controllers. Other programs writing to the project at the same time are not coordinated.
- A cancelled run stops a write at the next check before a file is published. Files a patch already published stay written.

## Run commands

`exec_command` runs a shell command from the project root and waits for it to exit. The model supplies the command and a short reason:

```json
{ "command": "pnpm test", "reason": "Verify the changes to the order tests" }
```

The `reason` is required and exists for you: a `tool.before` hook can show it to a person who approves the call, or log it. The result is `{ stdout, stderr, truncated, exitCode }`. A nonzero `exitCode` is a normal result, not an error: the model reads the output and decides what to do.

Configure the tool with an object, or turn it off:

```ts
import { WorkspacePlugin } from "@beavory/workspace";

const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    exec_command: {
      timeoutMs: 120_000,          // default 30,000
      maxOutputBytes: 100 * 1024,  // default 50 KiB
      env: { CI: "1" },
    },
  },
});
```

How commands behave:

- **Shell.** In a sandbox the command runs with `/bin/sh -c` inside the sandbox. On the host, Node's default shell runs it: `/bin/sh` on Linux and macOS, `%ComSpec%` (usually `cmd.exe`) on Windows. Set `shell` to use another executable.
- **Timeout.** A command that runs longer than `timeoutMs` is killed and the tool fails with `CommandTimeout`; the model sees `Tool failed: Command exceeded 30000 ms`. Cancelling the run kills the command too.
- **Process tree.** When the command exits, times out or is cancelled, the processes it started are stopped with it, so `npm start &` does not outlive the call. The call returns when the command itself exits, even if a process it left behind still holds its output open: output arriving in the next half second is kept, the rest is dropped. In a sandbox this uses the sandbox's `kill()`; on a Linux or macOS host it kills the command's process group. On a Windows host, processes left behind by a shell that already exited may survive.
- **No input.** Commands get no standard input. A command that asks a question reads end of input, so the model should use non-interactive flags such as `--yes`.
- **Output.** The tool reads all output and keeps the end: the last 2,000 lines or `maxOutputBytes` across stdout and stderr together, preferring complete lines. `truncated` is `true` when something was dropped. Output is decoded as UTF-8. NUL bytes, which commands such as `git ls-files -z` print between names, arrive as `�` (U+FFFD).
- **Live output.** While the command runs, its output arrives as `tool.progress` events with `{ stream, text }`, where `stream` is `"stdout"` or `"stderr"`. Reads are gathered and sent once they reach 8 KiB or after 100 ms, and a character cut between reads arrives whole. Only the first `maxOutputBytes` of output are reported, the most the result keeps, so a command that prints megabytes cannot flood a slow stream consumer; the rest reaches only the result, which then has `truncated: true`. The result does not change.
- **Exit codes.** A command killed by a signal reports `exitCode: null` on the host, and 128 plus the signal number in a sandbox.
- **Environment.** On the host, commands inherit only basic variables: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TERM` and `TMPDIR` on Linux and macOS, and `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `windir`, `ComSpec`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE` and `HOMEPATH` on Windows. Your API keys do not leak into commands by default. In a sandbox, commands get the sandbox's own environment. `env` adds variables in both cases.

`exec_command: false` removes `command_output` and `stop_command` as well.

To show a command's output as it runs, stream the execution and print the progress of `exec_command`:

```ts
import { tool } from "@beavory/core";

for await (const event of agent.stream("Run the tests and fix what fails")) {
  if (event.type === tool.progress && event.payload.toolName === "exec_command")
    process.stdout.write(event.payload.progress.text);
}
```

`event.payload.progress` is typed as `{ stream: "stdout" | "stderr"; text: string }` without a cast: see [Types](#types).

## Run background commands

A dev server or a file watcher never exits, so waiting for it would hit the timeout. For these, the model sets `background: true`:

```json
{ "command": "pnpm dev", "reason": "Serve the app while I test it", "background": true }
```

1. The call returns at once with `{ jobId }`, such as `{ "jobId": "job-1" }`.
2. The model reads the end of the output, stdout and stderr together, with `command_output({ jobId })`. It returns `{ output, truncated, running, exitCode }`, with the same limits as `exec_command`.
3. When the command exits on its own, the plugin sends the Session a message: `Background command job-1 exited with code 0. Read its output with command_output.` If the agent is idle, that message starts a new turn, so the agent can react to a crashed server without being asked.
4. `stop_command({ jobId })` stops the command and every process it started. A stopped command sends no exit message. Stopping, closing the Session and disposing the Controller wait at most 2 seconds for the command's output to end, so a process that left the command's process group (or, on Windows, outlived its shell) cannot hold them up; such a process may keep running.

Background commands belong to a [Session](../docs/sessions-and-threads.md):

- They need one. A background call made through `agent.generate()`, which has no Session, fails with `Background commands need a Session`.
- A Session sees and stops only its own commands. It can run at most `maxBackgroundJobs` at once (default 8); one more fails with `TooManyBackgroundCommands`.
- When the Session closes, or the Controller is disposed, its commands are stopped and their output is deleted.
- `timeoutMs` does not apply. A background command runs until it exits, is stopped or its Session closes.
- The plugin also writes each command's output to a log file in the host's temporary directory, outside any sandbox, and stops writing after `maxBackgroundOutputBytes` (default 10 MiB). If the log cannot be written (a full disk, a removed directory), only the log is lost: the command keeps running and `command_output` still returns its output.

Set the limits beside the other options, for example `exec_command: { maxBackgroundJobs: 2 }`.

## Choose and rename tools

Every tool is on by default. In `tools`, set a tool to `false` to remove it, set `name` to change the name the model sees, and pass the tool's options:

```ts
import { WorkspacePlugin } from "@beavory/workspace";

const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    apply_patch: false,
    edit_file: { name: "update_file" },
    exec_command: { name: "shell", timeoutMs: 60_000 },
    command_output: { name: "shell_output" },
  },
});
```

- A tool you leave out keeps its name and defaults. An unknown key in `tools` throws `InvalidConfiguration`.
- `exec_command` takes `true` (the defaults), `false` or an options object. Anything else, such as `null`, throws `InvalidConfiguration`.
- `stop_command` and `command_output` take only `name`. They exist only while `exec_command` is on.
- Renaming flows through: the `exec_command` description and the exit message name the renamed output tool. Hooks see the new name in `event.payload.tool.name`.

A renamed tool keeps the types of its default name: see [Types](#types).

The plugin's `configurationId` records the root, the write tools' names, which of them are confined, and the sandbox's isolation and root. Work saved under one setup does not resume under another: an interrupted or suspended run started before you change these fails with `ResumeIncompatible`. Turning off `exec_command` also removes a hook the plugin registers, which has the same effect. Finish or abort pending work before you change the setup.

## Gate tool calls

The plugin does not ask before it acts. Add your own policy with a `tool.before` hook in a [plugin](plugins-and-hooks.md). It sees the tool name and the model's arguments, including the command's `reason`, before the tool runs:

```ts
import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";

class WorkspacePolicyPlugin implements Plugin {
  readonly id = "workspace-policy";

  setup(beavory: PluginContext): void {
    beavory.hook(tool.before, event => {
      const { tool: called, arguments: args } = event.payload;
      const path = String(args.path ?? "").replaceAll("\\", "/");
      if (called.name === "read_file" && /(^|\/)\.env/.test(path))
        return ToolDecision.deny("Environment files are private. Ask the user for the value you need.");
      if (called.name === "exec_command" && /\bgit\s+push\b/.test(String(args.command)))
        return ToolDecision.deny("Do not push. Tell the user the branch is ready.");
    });
  }
}
```

Pass it next to the workspace plugin: `plugins: [new WorkspacePlugin({ sandbox }), new WorkspacePolicyPlugin()]`. A denied call does not run; the model gets your reason as the tool result and the run continues. To pause until a person approves instead, return a suspension from the hook; [Plugins and hooks](plugins-and-hooks.md) shows how.

A hook checks the text the model sent, not what a command does. `cat .env` or a script can still read a file your `read_file` rule blocks. Use the sandbox's `denyRead` for files commands must not read, and the hook for the file tools.

## Types

Importing `@beavory/workspace` declares its six tools in core's `ToolMap` under their default names. A typed Agent, one whose type you take with `typeof agent` (see [Types from your Agent](../reference/agent.md#types-from-your-agent)), then lists them in its state's `tools`, its `tool.*` events and its tool records, with each tool's output type:

| Tool | Output | Progress |
| --- | --- | --- |
| `read_file` | `{ text: string; nextLine: number \| null }` | none |
| `edit_file` | `string` | none |
| `apply_patch` | `{ paths: string[] }` | none |
| `exec_command` | `{ stdout, stderr, exitCode, truncated }`, or `{ jobId }` in the background | `{ stream, text }` |
| `stop_command` | `{ stopped: string }` | none |
| `command_output` | `{ output, truncated, running, exitCode }` | none |

The declaration applies to the whole program, so every typed Agent lists these tools, whether or not its Controller has the plugin. A tool you rename runs under its new name, but the types know it only by its default name.

## Use the tools without the plugin

To give an Agent only some tools, register the factories directly. Each takes exactly one of `sandbox` or `root`, with the same defaults as the plugin, and the key in `tools` is the name the model sees:

```ts
import { Agent } from "@beavory/core";
import { createEditFile, createExecCommand, createReadFile } from "@beavory/workspace";

const agent = new Agent({
  id: "workspace-editor",
  model,
  tools: {
    read_file: createReadFile({ sandbox }),
    update_file: createEditFile({ sandbox }),
    exec_command: createExecCommand({ sandbox, timeoutMs: 60_000 }),
  },
});
```

`createReadFile`, `createEditFile` and `createApplyPatch` take `confine`. `createEditFile` takes `reconcileEdit` and `createApplyPatch` takes `reconcilePatch`, the recovery callbacks described next. `createExecCommand` has no background mode: that needs the plugin and a Session. The file factories never start the sandbox, since they only need its host path; `createExecCommand` starts it on the first command, so a broken sandbox surfaces then instead of at startup.

## Recover an interrupted edit

If your process stops while `edit_file` or `apply_patch` is writing, Beavory cannot know whether the write landed. With [persistent storage](../integrations/storage.md), the conversation survives the restart, and `session.recover({ streamId })` continues it. For a tool that was running, recovery asks the tool what happened. Workspace's write tools pass that question to a `reconcile` callback you provide, because only you (or a person looking at the file) can tell:

```ts
import { WorkspacePlugin, type EditRecoveryDecision, type PatchRecoveryDecision } from "@beavory/workspace";

const editDecisions = new Map<string, EditRecoveryDecision>();
const patchDecisions = new Map<string, PatchRecoveryDecision>();

const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    edit_file: {
      reconcile: ({ toolExecutionId }) => editDecisions.get(toolExecutionId) ?? "unknown",
    },
    apply_patch: {
      reconcile: ({ toolExecutionId }) => patchDecisions.get(toolExecutionId) ?? { status: "unknown" },
    },
  },
});

// After the restart, once a person confirmed the interrupted edit landed:
editDecisions.set(toolExecutionId, "completed");
const thread = await session.thread.get(session.thread.getId()!);
const { activeStreamId } = await thread!.snapshot();
if (activeStreamId) await session.recover({ streamId: activeStreamId });
```

The `edit_file` callback receives `{ toolExecutionId, path, edits }`, and the `apply_patch` callback `{ toolExecutionId, patch }`. Before calling it, the tool checks that the target files can still be resolved; if not, the outcome is `unknown` without asking. What each answer does:

| Answer | Effect |
| --- | --- |
| `completed` | The write landed. Beavory restores the tool result and continues the original run. For `apply_patch`, return `{ status: "completed", paths }` listing every path in the patch, written as in the patch with `/`. A missing path makes the answer `unknown`. |
| `safeToRetry` | The write did not land and the original arguments can run again. Beavory runs the tool once more and continues. For `apply_patch`, return `{ status: "safeToRetry" }`. |
| `unknown` | Nobody knows. Beavory cancels the run and records that the write may have been applied. The next message starts a new run on the same Thread. Return this for a partly applied patch. |

Without a callback, an interrupted write is always `unknown`. `read_file` and `exec_command` have no recovery: a run interrupted while they ran is cancelled with the reason `ToolOutcomeUnknown`, since a command may have changed things Beavory cannot check. [State and checkpoints](../docs/state-and-checkpoints.md) explains recovery for the rest of the run.

## Related

| Goal | Start here |
| --- | --- |
| Pick and configure a sandbox | [Sandbox](sandbox.md) |
| Write a policy or approval hook | [Plugins and hooks](plugins-and-hooks.md) |
| Let the model script many tools in one call | [Code Mode](code-mode.md) |
| Run background commands in a conversation | [Sessions and threads](../docs/sessions-and-threads.md) |
| Persist conversations so recovery can find them | [Storage](../integrations/storage.md) |
| Serve the agent over HTTP | [Server](../docs/server/index.md) |

The [`@beavory/workspace` README](../../../plugins/workspace/README.md) lists every option and default.
