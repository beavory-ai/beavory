# @beavory/code-mode

Give the model one tool, `codemode`, for agents with many tools. The model
searches your tools, reads the declarations it needs and writes a short
JavaScript program that calls them, combines their results and returns a concise
value. The tool list never has to fit in the context, several dependent calls
cost one model round trip, and only the returned value enters the context.

Install with `npm install @beavory/code-mode`. It needs Node.js 24.22.1 or newer.

## Controller plugin

```ts
import { Controller } from "@beavory/core";
import { CodeModePlugin, KeywordToolSearch, truncateResult } from "@beavory/code-mode";

const controller = new Controller({
  id: "my-app",
  agent: assistant,
  plugins: [
    new CodeModePlugin({
      tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
      requireApproval: ["mail.sendEmail"],                 // optional, tool paths
      pinned: ["calendar.listEvents"],                     // optional, tool paths
      search: new KeywordToolSearch(),                     // default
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
directly.

## What the model sees

The `codemode` description explains the workflow and the script rules, and
lists each namespace with its number of tools. It holds no tool declarations,
so its size does not grow with your tools:

1. One script finds a tool and returns its TypeScript declaration:
   `const { results } = await codemode.search("list events"); return await codemode.describe(results[0].path);`.
   `codemode.describe("calendar")` returns the declarations of a whole namespace.
2. The next script calls the tool: `await calendar.listEvents({ from: "..." })`.

The description tells the model never to guess a function it has not seen
declared. Paths in `pinned` are the exception: their declarations always appear
in the description under `## Pinned tools`, so the model can call them on the
first turn without searching. Pin the few tools most conversations need. Pinned
tools are still searchable. An unknown or repeated path in `pinned` throws
`InvalidConfiguration`.

Inside a script:

- `codemode.search(query)` resolves to
  `{ results: { path, description, requiresApproval?: true, score }[], total, truncated }`:
  at most 10 results, best first. `total` counts every match and `truncated`
  says whether results were cut. An empty query returns no results; a query
  that is not a string rejects with a `TypeError`.
- `codemode.describe(target)` resolves to the declaration of a namespace or a
  tool path. A tool's declaration has its description as a doc comment, a
  `/** Requires approval. */` note when it needs approval, the input type from
  its `inputSchema` and the return type from its `outputSchema`
  (`Promise<unknown>` without one). An unknown target returns
  `"<target>" not found. Use codemode.search(query).`; a target that is not a
  string rejects with a `TypeError`.

`search` and `describe` only read configuration: they are not tool calls, emit
no progress, are not stored for replay and do not pause the run.

Write tool descriptions with the words people use when they ask for the task,
since search ranks on them. Declare an `outputSchema` (or describe the result's
shape in the description) so scripts can use results without guessing.

## Tool search

Search sits behind a small public interface, so you can replace it:

```ts
interface ToolSearch {
  search(query: string, entries: readonly ToolSearchEntry[]): ToolSearchMatch[] | Promise<ToolSearchMatch[]>;
}
interface ToolSearchEntry {
  path: string; namespace: string; name: string; description: string;
  inputJsonSchema: JsonObject; outputJsonSchema?: JsonObject;
}
interface ToolSearchMatch { path: string; score: number }
```

Beavory provides `KeywordToolSearch`, the default: a BM25F keyword ranking over
tool names, namespaces, descriptions and the property names and descriptions of
the input and output schemas, with stemming, prefix and one-typo matching. It
needs no dependency or service and indexes the entries on the first search. It
only matches ASCII words.

Embeddings, a hosted search service or anything else is yours to write:
implement `ToolSearch` and pass it as `search`. The entries array is built once
per `codemode` tool and passed to every search, so you can cache per array.
Return the same matches for the same query and entries, because a script that
pauses is replayed. The host drops paths that are not configured tools and
non-finite scores, keeps the best score per path, sorts by score and then path,
keeps the first 10 and fills `description` and `requiresApproval` from your
configuration, so a search cannot add tools or change approval. An error your
search throws rejects the script's `codemode.search` call.

## Scripts

A script is the body of an async function. It calls `await <namespace>.<name>(input)`
and returns a JSON value. A tool name that is not a JavaScript identifier is
called as `<namespace>["name"](input)`. A call without an argument, such as
`calendar.list()`, sends `{}`. No variables survive between `codemode`
calls. A missing name on a namespace is still a function: calling it throws
help that points to `codemode.search` and `codemode.describe`.

A completed run returns `{ result, logs }` to the model. A failure returns
`{ error: { name, message, line? }, logs }`, so the model can read it and react.
Error names are `CodeTimeout`, `CodeValueTooLarge`, `CodeReplayDiverged`,
`CodeApprovalDeclined` and `UnsupportedToolResult`, or the name
of an error the script threw. Calling a function that is not declared fails inside
the script as a `TypeError` (`<namespace>.<name> is not a function. ...`), which the
script can catch. Input that fails a tool's schema rejects with the validation
message and the tool's declaration; a result that fails the tool's
`outputSchema` rejects with the name `InvalidData`.

An inner tool that declares a `contextSchema` gets `context.context`, the
execution context parsed by that schema at each call, as the engine does for
its own tools. `codemode` declares a `contextSchema` that accepts any execution
context, including `null` for an Agent without one. Inner tools are not
registered on the Controller, so admission does not check their `contextSchema`:
a context it rejects fails that call with `InvalidData`, which the script can
catch.

While a script runs, `codemode` reports progress through `context.progress()`
(core's `tool.progress` event) for each inner call that runs; `tool` is the
call's path:

- `{ tool, seq, status: "started" }` before the tool runs;
- `{ tool, seq, progress }` for each progress value the inner tool emits;
- `{ tool, seq, status: "completed" }` when it returns, including a return that
  pauses the run, or `{ tool, seq, status: "failed" }` when it throws or its
  result is rejected.

`seq` is the call's position in the script. A call answered from the journal
on replay does not run and emits nothing, so each tool run reports its status
once.

Console lines are also reported as `{ logs }` while the script runs: lines are
gathered and sent once they reach 8 KiB as JSON or after 100 ms, and always
before the next call's progress. Reporting stops at the first line that would
take the reported lines past the value cap as JSON, so a script that logs a lot
cannot flood a stream consumer; the result's `logs` is trimmed as described in
Limits. A replay reports only the lines written after the call it paused at,
since the earlier run reported the rest.

The package declares `codemode` in core's `ToolMap`, so a typed Agent's state,
`tool.progress` and `tool.end` events type its progress and its
`{ result, logs }` or `{ error, logs }` output, and its `InterruptOf` includes
the paused run, a `tool-result` interrupt whose payload is `CodeModePending`.
The tool from `createRunCode()` is typed as a plain `Tool`, so an Agent without
a `contextSchema` can take it.

One `CodeModePlugin` per Controller: a second one, or another tool named
`codemode`, fails with `RegistrationConflict`. Invalid options throw
`InvalidConfiguration` from the constructor.

## Without the plugin

```ts
import { createRunCode } from "@beavory/code-mode";

const runCode = createRunCode({ tools: { calendar: [listEvents, createEvent] } });
const agent = new Agent({ id: "assistant", model, tools: { codemode: runCode } });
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
- Discovery: a `codemode.search` query or `codemode.describe` target longer
  than 1,000 characters rejects that call, so a huge query cannot block the
  host.
- Results pass through unchanged unless you set `transformResult`.

`truncateResult(value, { maxTokens })` shrinks a value structurally to about
`maxTokens * 4` characters (default `maxTokens` 6000, about 24,000 characters).
`maxTokens` must be a positive safe integer, and options an object; anything
else, `NaN` included, throws `InvalidConfiguration`.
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
- `{ kind: "suspension", tool, input, payload, responseJsonSchema }`. `payload` and
  `responseJsonSchema` come from the inner tool; respond as that tool expects.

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
`codemode.search` and `codemode.describe` are not stored: on replay they answer
from the current configuration. If that makes the script call a different tool
than before the pause, the run ends with `CodeReplayDiverged` as well.

Notes:

- Stored call records are kept in the thread's plugin state, per `codemode`
  call, through core's tracked effects. Pruning them is future work.
- Calls are stored only when a tool can pause (`requireApproval` is set, or a
  listed tool has `resume` or `responseSchema`), and on every resume, so a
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
[`@beavory/sandbox`](../../packages/sandbox/README.md) sandbox instead:

```ts
import { CodeModePlugin } from "@beavory/code-mode";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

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

To serve several users, pass a function instead:
`sandbox: ({ scope }) => new DockerSandbox({ name: String(scope.userId) })` gives
each Session scope a sandbox of its own, started by its first script and closed
by the plugin with the last Session that used it. A scope without the field
fails the call. `createRunCode()` takes one sandbox, not a function.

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

- **`tool.before` hooks do not see inner calls.** Hooks such as
  `ToolApprovalPlugin` from the plugin guide run for `codemode` itself, not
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
