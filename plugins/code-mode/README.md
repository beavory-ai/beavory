# @tessar/code-mode

Give the model one tool, `codemode`. The model writes a short JavaScript
program that calls your tools, combines their results and returns a concise
value. Several dependent calls cost one model round trip, and only the returned
value enters the context.

Install with `npm install @tessar/code-mode`. It needs Node.js 24.22.1 or newer.

## Controller plugin

```ts
import { Controller } from "@tessar/core";
import { CodeModePlugin, truncateResult } from "@tessar/code-mode";

const controller = new Controller({
  id: "my-app",
  agent: assistant,
  plugins: [
    new CodeModePlugin({
      tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
      requireApproval: ["mail.send_email"],                // optional, tool paths
      timeoutMs: 60_000,                                   // default
      transformResult: (result) => truncateResult(result), // optional
    }),
  ],
});
```

The plugin registers `codemode`. `tools` maps namespace names to tools; a tool's
path is `<namespace>.<toolName>`. A namespace name must be a JavaScript identifier
that is not reserved (`codemode`, `console`) or already a script global (`Math`,
`JSON`, ...), and tool names are unique within a namespace. The listed tools are callable only from
scripts; register a tool on the Agent as well if the model should also call it
directly. The `codemode` description holds a TypeScript declaration of each
namespace and its tools, so the model sees names, descriptions and input types.

A script is the body of an async function. It calls `await <namespace>.<name>(input)`
and returns a JSON value. A tool name that is not a JavaScript identifier is
called as `<namespace>["name"](input)`. A call without an argument, such as
`calendar.list()`, sends `{}`. No variables survive between `codemode`
calls.

A completed run returns `{ result, logs }` to the model. A failure returns
`{ error: { name, message, line? }, logs }`, so the model can read it and react.
Error names are `CodeTimeout`, `CodeValueTooLarge`, `CodeReplayDiverged`,
`CodeApprovalDeclined` and `UnsupportedToolResult`, or the name
of an error the script threw. Calling a function that is not declared fails inside
the script as a `TypeError` (`<namespace>.<name> is not a function. ...`), which the
script can catch. Input that fails a tool's schema rejects with the validation
message and the tool's declaration; a result that fails the tool's
`outputSchema` rejects with the name `InvalidToolResult`.

While a script runs, `codemode` emits progress through its `emit` (core's
`tool.update`) for each inner call that runs:

`tool` is the call's path.

- `{ tool, seq, status: "started" }` before the tool runs;
- `{ tool, seq, progress }` for each progress value the inner tool emits;
- `{ tool, seq, status: "completed" }` when it returns, including a return that
  pauses the run, or `{ tool, seq, status: "failed" }` when it throws or its
  result is rejected.

`seq` is the call's position in the script. A call answered from the journal
on replay does not run and emits nothing, so each tool run reports its status
once.

One `CodeModePlugin` per Controller: a second one, or another tool named
`codemode`, fails with `RegistrationConflict`. Invalid options throw
`InvalidConfiguration` from the constructor.

## Without the plugin

```ts
import { createRunCode } from "@tessar/code-mode";

const runCode = createRunCode({ tools: { calendar: [listEvents, createEvent] } });
const agent = new Agent({ id: "assistant", model, tools: [runCode] });
```

`createRunCode()` takes the same options. Only `CodeModePlugin` supports
approval and tools that suspend: `createRunCode()` rejects `requireApproval`
with `InvalidConfiguration`, and an inner call to a tool that suspends rejects
inside the script.

## Limits and defaults

- `timeoutMs`: 60,000. It covers one run of the script; each replay has its
  own timeout. The child process is killed when it passes.
- Value cap: no value crossing the boundary may be longer than 1,000,000
  UTF-16 code units as JSON. That covers the code, each inner input and result,
  and the returned value. A larger value ends the run with `CodeValueTooLarge`.
- Logs over the same cap lose their oldest half, repeatedly, until they fit,
  and an `[earlier console output dropped]` marker takes its place.
- Inner calls run one at a time, in call order, even under `Promise.all`.
- Results pass through unchanged unless you set `transformResult`.

`truncateResult(value, { maxTokens })` shrinks a value structurally to about
`maxTokens * 4` characters (default `maxTokens` 6000, about 24,000 characters).
It cuts long arrays, strings and objects, keeps the output valid JSON and adds a
`--- TRUNCATED ---` marker that says how much was dropped.

## Approval with `requireApproval`

Tools whose paths are in `requireApproval`, and listed tools that suspend on their own
(`context.suspend()`), pause the run. `codemode` then suspends the turn like any
suspending tool, and the application resumes it through the usual resume API.

The suspension payload is typed as `CodeModePending`:

- `{ kind: "approval", tool, input }`, where `tool` is the call's path. Respond with `{ approved: boolean }`.
  Declining ends the run with `CodeApprovalDeclined`; calls already made stay
  done.
- `{ kind: "suspension", tool, input, payload, resumeSchema }`. `payload` and
  `resumeSchema` come from the inner tool; respond as that tool expects.

An invalid response suspends again with the same payload plus an
`invalidResponse` message.

Approval works by replay. When the response arrives, `codemode` runs the script
again in a new child process. Calls that already finished return their stored
result without running the tool again. The first call without a stored result is
the pending one, and the response applies to it. Later calls run live and may
pause again.

So a script that can pause must be deterministic: it calls tools in a fixed
order with fixed inputs. Do not let `Date.now()` or `Math.random()` decide which
calls happen or what they receive. The approval request is stored with the exact
input the person saw. If the script reaches that call with a different input on
replay, the run ends with `CodeReplayDiverged` and the tool does not run.

Notes:

- Stored call records are kept in the thread's plugin state, per `codemode`
  call, through core's tracked effects. Pruning them is future work.
- Calls are stored only when a tool can pause (`requireApproval` is set, or a
  listed tool has `resume` or `resumeSchema`), and on every resume, so a
  configuration change between the pause and the resume does not run completed
  calls again. Otherwise calls run directly.
- Each stored call writes the thread's checkpoint twice, and its record lasts
  as long as the thread. Long threads with many stored calls grow storage.
- A call that completed before a process crash does not run again on recovery.
  A call that was running during the crash fails as recovery required.

## Sandbox

Each script runs in a new `node` process started with `--permission` (no file
access, child processes or worker threads), code generation from strings
disabled and a 128 MiB heap. Inside it the script runs in a `node:vm` context
that has only the namespace objects and a capturing `console`: no `process`, `require`,
`fetch` or dynamic `import`. `eval` and `Function` exist but throw `EvalError`.
The host passes the bootstrap on the command line (no file is written) and
exchanges one JSON message per line over the process's stdin and stdout.

Without a sandbox, that process is this Node binary on the host, with an empty
environment. Pass `sandbox` to run it inside any
[`@tessar/sandbox`](../../packages/sandbox/README.md) sandbox instead:

```ts
import { CodeModePlugin } from "@tessar/code-mode";
import { DockerSandbox } from "@tessar/sandbox";
import { WorkspacePlugin } from "@tessar/workspace";

const sandbox = new DockerSandbox({ root: process.cwd() });
const controller = new Controller({
  id: "my-app",
  agent: assistant,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents, createEvent] }, sandbox }),
  ],
});
await controller.initialize();
// ...
await controller.dispose();
await sandbox.close();
```

One sandbox can be shared with Workspace, as above; it starts once. The plugin
awaits `sandbox.start()` during `controller.initialize()`, so an unavailable
sandbox fails there. `createRunCode({ tools, sandbox })` used without the plugin
starts it on the first run. Neither closes the sandbox: you own it.

A sandbox works with Code Mode when:

- `node` (24.22.1 or newer, for `--permission`) is on the sandbox's PATH. The
  default `DockerSandbox` image has it. When the sandbox cannot find `node`
  (exit code 127), the run fails with `InvalidConfiguration`.
- Its processes have two-way stdio: `stdin` reaches the process and `stdout`
  comes back while it runs. The host sends a hello line before the script and
  waits up to 30 seconds for the answer (the run's `timeoutMs` still applies,
  so a shorter timeout ends the run first). Without an answer the run fails
  with `InvalidConfiguration` and the process is killed.

The script behaves the same at every level, and still cannot read files even
in a sandbox shared with Workspace. Inner tools always run on the host, so tool
credentials never enter the sandbox. Tool lookup, validation, ordering, replay,
approval, the timeout, the value cap and `transformResult` also stay on the
host.

The host kills the process on a timeout, a value over the cap, a pending
approval, or when `codemode` is aborted. A stored call waits for the tool to
settle before `codemode` returns, so if an inner tool ignores the abort, the
timeout result arrives only when that tool finishes. A process that exits
unexpectedly (a script that exhausts its heap, say) rejects `codemode` with
`CodeExecutorExited`, naming the exit code or signal; the next run starts a new
process. A process that writes anything to stdout other than a well-formed
message, or a line longer than 64 Mi characters, is killed, and `codemode` rejects with
`CodeExecutorInvalidMessage`.

## Warnings

- **`tool.before` hooks do not see inner calls.** Hooks such as `block-write`
  and `tool-approval` from the plugin examples run for `codemode` itself, not
  for the tools a script calls. A tool that needs approval inside scripts goes
  in `requireApproval`; a tool you must never run from a script does not go in
  `tools`.
- **`node:vm` is not a security boundary.** A script that escapes it reaches
  the child process. That process cannot read or write files or start
  processes, but it can still open network connections. Do not run hostile
  code without a sandbox; pass one that isolates the process for that.
- **Calls can repeat after a crash outside a suspension.** If the process
  crashes while a script runs and the run is not stored (no tool can pause, or
  `createRunCode()` without the plugin), core runs `codemode` again and inner
  calls that already completed may run a second time.
- **A busy child can outlive a dead host.** The host kills the child on a
  timeout or abort. If the host process itself dies while a script loops, the
  child can keep running until it is stopped from outside.
