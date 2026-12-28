---
title: Scripts
description: "What a script can do, what comes back, and where it runs."
---

# Scripts

The model writes a small JavaScript program that calls your tools. It runs outside your process, with limits.

## What a script can do

A script is the body of an async function. It calls tools with `await <namespace>.<tool>(input)`, can use standard JavaScript (`Array`, `Map`, `JSON`, `Math`, `Date` and so on), and returns a JSON value.

```js
const events = await calendar.listEvents({ date: "2026-12-18" });
console.log("found", events.length);
const late = events.filter(event => event.start >= "12:00");
return late.map(event => event.title);
// → { result: ["Review"], logs: ["found 2"] }
```

- **Globals.** The only extra globals are your namespaces, `codemode` and a `console` whose output is captured into `logs` and reported as [progress](index.md#hooks-and-inner-calls) as the script writes it. There is no `require`, `import`, `fetch`, `process` or `setTimeout`, and no file access. `eval` and `new Function` throw.
- **Input.** A call without an argument, such as `crm.listCustomers()`, sends `{}`. The input must be JSON.
- **Results.** A tool that returns an object or array gives the script that value. A tool that returns text gives a string. A tool whose result holds other content, such as an image, rejects with `UnsupportedToolResult`.
- **Order.** Inner calls run one at a time, in the order the script makes them, even under `Promise.all`. Writing `Promise.all` is fine; it does not make the calls parallel.
- **No memory between scripts.** Each `codemode` call starts a new process. Variables from one script are gone in the next; the model carries what it needs in the conversation.

### What the model gets back

A script that finishes returns `{ result, logs }` as the tool result. A script that fails returns `{ error: { name, message, line? }, logs }` instead, so the model can read the error and write a better script. The failure is a normal tool result: the agent's run continues.

Real failures, as the model sees them:

```js
await calendar.listEvent({ date: "2026-12-18" }); // a typo in the tool name
// → { error: { name: "TypeError", message: "calendar.listEvent is not a function. Use codemode.search(\"...\") or codemode.describe(\"calendar\").", line: 1 }, logs: [] }

await calendar.createEvent({ title: 1 });          // input that fails the schema
// → { error: { name: "ZodError", message: "Invalid input for calendar.createEvent:\n✖ Invalid input: expected string, received number\n  → at title\n✖ ...\n/** Create a calendar event. */\ncreateEvent(input: { title: string; date: string; start?: string }): Promise<{ id: string }>;" }, logs: [] }

throw new Error("boom");
// → { error: { name: "Error", message: "boom", line: 1 }, logs: [] }
```

- An input that fails the tool's `inputSchema` rejects inside the script with the validation message and the tool's declaration, so the model can correct the call without another `describe`. The tool does not run.
- A tool that throws rejects inside the script with the tool's error. A script can catch it with `try`/`catch` and continue.
- A result that fails the tool's `outputSchema` rejects with the name `InvalidData`.
- `line` points at the script line, counting from 1, when the error came from the script's own code.

Code Mode's own errors use these names:

| Name | When |
| --- | --- |
| `CodeTimeout` | The script ran longer than `timeoutMs` (default 60 seconds). The process is killed. |
| `CodeValueTooLarge` | The code, a tool input, a tool result or the return value is longer than 1,000,000 characters as JSON. |
| `UnsupportedToolResult` | A tool returned content other than text or JSON data. |
| `CodeApprovalDeclined` | A person declined a call in `requireApproval`. |
| `CodeReplayDiverged` | After an approval, the script did not repeat the calls it made before pausing. |

Logs longer than the same 1,000,000-character cap lose their oldest half, repeatedly, until they fit, and start with an `[earlier console output dropped]` marker.

Two failures are not results but errors of the `codemode` call itself, which the model sees as a failed tool call: `CodeExecutorExited` when the script's process dies (for example, a script that exhausts its 128 MiB heap) and `CodeExecutorInvalidMessage` when the process writes something other than the expected protocol to stdout. The next script starts a new process.

Set `timeoutMs` to change the limit. It must be an integer from 1 to 2,147,483,647 and covers one run of the script:

```ts
new CodeModePlugin({ tools: { reports: [runReport] }, timeoutMs: 120_000 });
```

## Limit large results

The value a script returns reaches the model unchanged, up to the 1,000,000-character cap. A script that returns a 5,000-row table fills the context as surely as a tool would. To cap what a script can put into the context, set `transformResult`, which runs on every successful result before the model sees it. `truncateResult` shrinks a value until it fits a token budget and keeps it valid JSON:

```ts
import { CodeModePlugin, truncateResult } from "@beavory/code-mode";

new CodeModePlugin({
  tools: { calendar: [listEvents] },
  transformResult: result => truncateResult(result, { maxTokens: 2000 }),
});
```

`truncateResult` counts about 4 characters per token (default `maxTokens` 6000, about 24,000 characters). `maxTokens` must be a positive safe integer; `NaN`, `0`, a fraction, `Infinity` or options that are not an object throw `InvalidConfiguration`. Each pass halves every array, then every long string, then every object's keys, and leaves a marker that says how much was dropped:

```ts
truncateResult({ rows: fiftyRows }, { maxTokens: 100 });
// → { rows: [ {...}, {...}, {...}, {...}, {...}, {...}, "--- TRUNCATED --- 44 more items" ] }
```

The marker tells the model there is more, so it can write a narrower script. If `transformResult` throws, the model gets `{ error, logs }` as for any failure. If it returns a value that is not JSON, the `codemode` call fails with `InvalidData` (`details.target` `"toolOutput"`).

## Run scripts in a sandbox

Each script runs in a new `node` process with Node's permission model (`--permission`: no file access, no child processes, no worker threads), code generation from strings disabled and a 128 MiB heap. Inside it, the script runs in a `node:vm` context with only your namespaces, `codemode` and `console`. Without a sandbox, that process is the host's own Node binary, started with an empty environment.

That is a guard against mistakes, not against an attacker. `node:vm` is not a security boundary, and a script that escapes it reaches a process that can still open network connections. To run model-written code you do not trust, pass a [sandbox](../sandbox.md). One sandbox can serve both Workspace and Code Mode:

```ts
import { Agent, Controller } from "@beavory/core";
import { CodeModePlugin } from "@beavory/code-mode";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new DockerSandbox({ root: process.cwd() });
const agent = new Agent({ id: "assistant", model });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents, createEvent] }, sandbox }),
  ],
});
try {
  await controller.initialize(); // starts the sandbox once
  // ...
} finally {
  await controller.dispose();
  await sandbox.close();
}
```

- **Only the script moves.** Your tools still run on the host, so their credentials never enter the sandbox. Tool lookup, validation, ordering, replay, approval, the timeout, the size cap and `transformResult` also stay on the host.
- **The script behaves the same.** It still cannot read files, even in a sandbox shared with Workspace.
- **`node` must be on the sandbox's PATH**, version 24.22.1 or newer. The default `DockerSandbox` image has it. If the sandbox cannot find `node`, the run fails with `InvalidConfiguration`: every sandbox reports a missing program as exit code 127, which Code Mode reads as `node` missing.
- **Startup.** The plugin starts the sandbox during `controller.initialize()`, so an unavailable sandbox fails there, not on the first script. The host then waits up to 30 seconds for each new process to answer; the run's `timeoutMs` still applies.
- **You own the sandbox.** The plugin starts it but never closes it. Close it after the Controller.

### A sandbox for each user

When one server serves many users, pass a function. Each user's scripts then run in that user's sandbox. Workspace takes the same function, and because `DockerSandbox` finds a sandbox by its `name`, both plugins work in the same one:

```ts
import { CodeModePlugin } from "@beavory/code-mode";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const plugins = [
  new WorkspacePlugin({
    sandbox: ({ scope }) => new DockerSandbox({ name: String(scope.userId) }),
  }),
  new CodeModePlugin({
    tools: { calendar: [listEvents, createEvent] },
    sandbox: ({ scope }) => new DockerSandbox({ name: String(scope.userId) }),
  }),
];
```

`scope` is the scope of the Session; see [Give every user their own computer](../workspace-tools/index.md#give-every-user-their-own-computer) for where it comes from.

- **Nothing starts until a user's first script.** The time a sandbox takes to start does not count against `timeoutMs`.
- **The plugin closes these sandboxes**, once the last Session that used one closes, so return a new object each time.
- **A missing field is an error.** If a Session has no `userId` in its scope, the `codemode` call fails and says so.
- **A paused script continues in the same user's sandbox.** `resume` opens it again if it was closed while a person decided.

A sandbox you write yourself works with Code Mode when its processes have two-way stdio: `stdin` reaches the process and `stdout` comes back while it runs. See [Sandbox](../sandbox.md).

The host kills the script's process on a timeout, an oversized value, a pending approval, or when the run is cancelled. If the host process itself dies while a script loops, the child can keep running until something outside stops it.
