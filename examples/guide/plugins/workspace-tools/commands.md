---
title: Commands
description: "Run shell commands, also in the background."
---

# Commands

Tests, builds and git are commands. The Agent can wait for one or leave it running.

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
      timeoutMs: 60_000,           // default 120,000 (2 minutes)
      maxTimeoutMs: 1_800_000,     // default 600,000 (10 minutes)
      maxOutputBytes: 100 * 1024,  // default 50 KiB
      env: { CI: "1" },
    },
  },
});
```

How commands behave:

- **Shell.** In a sandbox the command runs with `/bin/sh -c` inside the sandbox. On the host, Node's default shell runs it: `/bin/sh` on Linux and macOS, `%ComSpec%` (usually `cmd.exe`) on Windows. Set `shell` to use another executable. The tool's description tells the model which shell and system its commands meet, such as `cmd.exe on Windows` or `/bin/sh in a Linux container`.
- **Timeout.** A command may run for `timeoutMs`. For a long install or test suite the model asks for more with `timeoutSeconds` in the call, up to your `maxTimeoutMs`. A command that takes longer is stopped, and the model still gets what it printed, so it can tell a slow command from a stuck one: `exitCode` is 124 and `stderr` ends with a note that it was stopped. Cancelling the run kills the command too.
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

`event.payload.progress` is typed as `{ stream: "stdout" | "stderr"; text: string }` without a cast: see [Types](index.md#types).

## Run background commands

A dev server or a file watcher never exits, so waiting for it would hit the timeout. For these, the model sets `background: true`:

```json
{ "command": "pnpm dev", "reason": "Serve the app while I test it", "background": true }
```

1. The call returns at once with `{ jobId }`, such as `{ "jobId": "job-1" }`.
2. The model reads the end of the output, stdout and stderr together, with `command_output({ jobId })`. It returns `{ output, truncated, running, exitCode }`, with the same limits as `exec_command`.
3. When the command exits on its own, the plugin sends the Session a message: `Background command job-1 exited with code 0. Read its output with command_output.` If the agent is idle, that message starts a new turn, so the agent can react to a crashed server without being asked.
4. `stop_command({ jobId })` stops the command and every process it started. A stopped command sends no exit message. Stopping, closing the Session and disposing the Controller wait at most 2 seconds for the command's output to end, so a process that left the command's process group (or, on Windows, outlived its shell) cannot hold them up; such a process may keep running.

Background commands belong to a [Session](../../docs/sessions/index.md):

- They need one. A background call made through `agent.generate()`, which has no Session, fails with `Background commands need a Session`.
- A Session sees and stops only its own commands. It can run at most `maxBackgroundJobs` at once (default 8); one more fails with `TooManyBackgroundCommands`.
- When the Session closes, or the Controller is disposed, its commands are stopped and their output is deleted.
- `timeoutMs` and `timeoutSeconds` do not apply. A background command runs until it exits, is stopped or its Session closes.
- The plugin also writes each command's output to a log file in the host's temporary directory, outside any sandbox, and stops writing after `maxBackgroundOutputBytes` (default 10 MiB). If the log cannot be written (a full disk, a removed directory), only the log is lost: the command keeps running and `command_output` still returns its output.

Set the limits beside the other options, for example `exec_command: { maxBackgroundJobs: 2 }`.
