---
title: Code Mode
description: Give an agent with many tools one codemode tool. The model searches your tools and writes one short script that calls them, with @beavory/code-mode.
---

# Code Mode

Code Mode is for agents with many tools. Normally every tool's name, description and input schema goes into every model request, and every tool call costs a model round trip: the model calls a tool, reads the whole result, then decides on the next call. With dozens of tools the definitions fill the context, and a task that chains five calls takes five round trips and puts every intermediate result in front of the model.

`@beavory/code-mode` replaces all of that with one tool, `codemode`. Its description lists only your tool namespaces (groups such as `calendar` or `mail`). Inside a script, the model calls `codemode.search()` and `codemode.describe()` to find the tools it needs and read their TypeScript declarations, then writes a short JavaScript script that calls them, filters the results and returns only what it needs. The context stays small however many tools you add, several dependent calls cost one round trip, and large intermediate results never reach the model.

Code Mode is a [plugin](plugins-and-hooks.md). Your tools stay ordinary Beavory tools made with `defineTool`, and they run in your process; only the model's script runs in a separate Node process.

## Quickstart

Install the package:

```sh
npm install @beavory/code-mode
```

Save this as `code-mode.ts`. The scripted model writes the script a real model would write, so it runs without an API key:

```ts
import { Agent, Controller } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { z } from "zod";

const listEvents = defineTool({
  name: "listEvents",
  description: "List calendar events on one day.",
  inputSchema: z.object({ date: z.string().describe("YYYY-MM-DD") }),
  outputSchema: z.array(z.object({ title: z.string(), start: z.string() })),
  execute: () => [{ title: "Standup", start: "09:00" }, { title: "Review", start: "15:00" }],
});

const sendEmail = defineTool({
  name: "sendEmail",
  description: "Send an email to one address.",
  inputSchema: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
  execute: () => ({ sent: true }),
});

// The model writes one script that calls a tool and returns only what it needs.
const script = `
const events = await calendar.listEvents({ date: "2026-12-18" });
return events.map(event => event.start + " " + event.title);
`;
const model = new MockModel([
  { toolCalls: [{ name: "codemode", input: { code: script } }] },
  { text: "You have Standup at 09:00 and Review at 15:00." },
]);

const agent = new Agent({ id: "assistant", model });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new CodeModePlugin({
      tools: { calendar: [listEvents], mail: [sendEmail] },
    }),
  ],
});

try {
  await controller.initialize();
  await agent.generate("What is on my calendar today?");

  // What the model saw, and what the script returned.
  console.log(model.calls[0]!.tools.map(tool => tool.name));
  console.log(JSON.stringify(model.calls[1]!.messages.at(-1)!.content));
} finally {
  await controller.dispose();
}
```

Run `node code-mode.ts`:

```text
[ 'codemode' ]
[{"type":"data","data":{"result":["09:00 Standup","15:00 Review"],"logs":[]}}]
```

Here is what happened:

1. `controller.initialize()` ran the plugin's setup, which registered one tool, `codemode`. The first model request carried only that tool; `listEvents` and `sendEmail` were never sent as tool definitions.
2. The model called `codemode` with a script. Code Mode started a new Node process, ran the script there, and each time the script called `calendar.listEvents(...)` it asked the host to run your tool. The tool's result went back into the script.
3. The script turned two event objects into two strings and returned them. Only that return value, wrapped as `{ result, logs }`, became the tool result the model read on its second request.

The `codemode` description the model reads looks like this (abbreviated):

```text
Run a JavaScript script and return a JSON value. Scripts call tools through namespaces.

## Workflow
`codemode.search(query)` and `codemode.describe(pathOrNamespace)` return values you can use in the same script, ...

## Rules
- The only globals are the namespaces below, `codemode` and `console`, plus standard JavaScript. ...
- Never guess a function. If you have not seen its declaration in this conversation, search and describe it first.
...

## Namespaces
- `calendar` (1 tool)
- `mail` (1 tool)
```

It grows by one line per namespace, not per tool.

## When to use Code Mode

Use Code Mode when an agent has many tools, dozens or more, or when its tasks chain several calls and filter large results. Skip it for a handful of tools: register them on the Agent, so the model sees every declaration up front and calls them directly without a discovery step.

| | Tools on the Agent | Code Mode |
| --- | --- | --- |
| What each request carries | Every tool's name, description and schema | One `codemode` tool and a list of namespaces |
| Finding a tool | The model already sees them all | The model searches and describes before its first call to a tool |
| Several dependent calls | One model round trip per call | One script, one round trip |
| What the model reads back | Every tool result in full | Only the value the script returns |
| Per-call hooks (`tool.before`, `tool.end`) | Run for each tool | Run for `codemode` only; see [Hooks and inner calls](#hooks-and-inner-calls) |
| Extra moving parts | None | A Node process per script, optionally a [sandbox](sandbox.md) |

You can mix both. Tools on the Agent stay directly callable; tools listed in Code Mode are callable only from scripts. A tool you want in both places goes in both.

## Group tools into namespaces

`tools` maps namespace names to arrays of tools. A tool's path is `<namespace>.<toolName>`, and a script calls it by that path:

```ts
new CodeModePlugin({
  tools: {
    calendar: [listEvents, createEvent],
    mail: [sendEmail, searchMail],
    crm: [findCustomer, updateCustomer],
  },
});
```

```js
// Inside a script
const customer = await crm.findCustomer({ email: "ana@example.com" });
await calendar.createEvent({ title: "Call " + customer.name, date: "2026-12-19" });
```

- Each namespace becomes a global in the script, so its name must be a JavaScript identifier that is not a reserved word, not `codemode` or `console`, and not already a script global such as `Math` or `JSON`. Tool names must be unique within a namespace; the same name in two namespaces is fine.
- A tool name that is not an identifier, such as `list-events`, is called with brackets: `calendar["list-events"](input)`.
- Group by the words people use: the model sees only the namespace names until it searches, so `billing` tells it more than `tools2`.
- Invalid options throw `InvalidConfiguration` from the `CodeModePlugin` constructor, not later at initialization.

The plugin's ID is `code-mode`, and it registers a tool named `codemode`. A Controller can have one: a second `CodeModePlugin`, or any other tool named `codemode`, fails `initialize()` with `RegistrationConflict`.

## How the model finds tools

The description tells the model never to guess a function it has not seen declared. So a typical first script searches and describes, and the next script calls. Both helpers are available in every script:

```js
// One script: find a tool and read its declaration.
const { results } = await codemode.search("list events");
return await codemode.describe(results[0].path);
```

`codemode.search(query)` resolves to at most 10 matches, best first. With the calendar namespace from the quickstart plus a `createEvent` tool:

```js
await codemode.search("list events");
// → {
//     results: [
//       { path: "calendar.listEvents", description: "List calendar events on one day.", score: 12.44 },
//       { path: "calendar.createEvent", description: "Create a calendar event.", score: 0.81 },
//     ],
//     total: 2,
//     truncated: false,
//   }
```

`total` counts every match and `truncated` says whether some were cut. A result for a tool in `requireApproval` also has `requiresApproval: true`. An empty query returns no results.

`codemode.describe(target)` takes a namespace or a tool path and resolves to TypeScript declarations built from your schemas:

```js
await codemode.describe("calendar");
// → declare const calendar: {
//     /** List calendar events on one day. */
//     listEvents(input: { /** YYYY-MM-DD */ date: string }): Promise<{ title: string; start: string }[]>;
//     /** Create a calendar event. */
//     createEvent(input: { title: string; date: string; start?: string }): Promise<{ id: string }>;
//   };

await codemode.describe("calendar.nope");
// → "\"calendar.nope\" not found. Use codemode.search(query)."
```

`search` and `describe` only read your configuration. They are not tool calls: they emit no progress, are not stored for replay and never pause the run.

### Write tools the model can find

The model never sees your tools until it searches, so the search text is the tool's only advertisement.

- **Describe the task in the words people use.** The default search ranks on the tool name, the namespace, the description, and the property names and `.describe()` texts of the input and output schemas. "List calendar events on one day" matches "what's on my calendar"; "Fetch rows from cal_v2" does not.
- **Give each tool an `outputSchema`.** The declaration then shows the return type, as `listEvents` does above, and the script can use the result without guessing its shape. Without one, the declaration says `Promise<unknown>` and the model has to call the tool once to see what comes back.
- **Describe fields.** `z.string().describe("YYYY-MM-DD")` appears as a doc comment in the declaration, which is where the model learns your formats.

### Pin the tools most conversations need

Searching costs the model one script before its first real call. For the few tools almost every conversation uses, list their paths in `pinned`. Their declarations then appear in the `codemode` description under `## Pinned tools`, and the model can call them on its first turn:

```ts
new CodeModePlugin({
  tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
  pinned: ["calendar.listEvents"],
});
```

Pinned tools stay searchable. Each pinned declaration adds to every request, so pin a few tools, not a namespace. An unknown or repeated path in `pinned` throws `InvalidConfiguration`.

### Replace the search

The default ranking, `KeywordToolSearch`, is a keyword search (BM25F) with stemming, prefix matching and one-typo matching. It needs no dependency or service, indexes your tools on the first search, and matches only ASCII words. To rank with embeddings, a hosted search service or another language, implement the `ToolSearch` interface and pass it as `search`:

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

This one ranks by embedding similarity. The entries array is built once per `codemode` tool and passed to every search, so it can serve as a cache key:

```ts
import { CodeModePlugin, type ToolSearch, type ToolSearchEntry, type ToolSearchMatch } from "@beavory/code-mode";

type Embed = (text: string) => Promise<number[]>;

function cosine(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! ** 2;
    normB += b[i]! ** 2;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

class EmbeddingToolSearch implements ToolSearch {
  readonly #embed: Embed;
  readonly #vectors = new WeakMap<readonly ToolSearchEntry[], Promise<number[][]>>();

  constructor(embed: Embed) {
    this.#embed = embed;
  }

  async search(query: string, entries: readonly ToolSearchEntry[]): Promise<ToolSearchMatch[]> {
    let vectors = this.#vectors.get(entries);
    if (!vectors) {
      vectors = Promise.all(entries.map(entry => this.#embed(`${entry.path}: ${entry.description}`)));
      this.#vectors.set(entries, vectors);
    }
    const queryVector = await this.#embed(query);
    return (await vectors).map((vector, i) => ({ path: entries[i]!.path, score: cosine(queryVector, vector) }));
  }
}

new CodeModePlugin({
  tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
  search: new EmbeddingToolSearch(embed),
});
```

What Code Mode does with your matches:

- It drops paths that are not configured tools and scores that are not finite, keeps the best score per path, sorts by score and then path, and keeps the first 10. You can return every entry; you do not need to sort or cut.
- It fills in `description` and `requiresApproval` from your configuration, so a search cannot add tools, rename them or change what needs approval.
- An error your search throws rejects the script's `codemode.search` call, which the script can catch.
- Return the same matches for the same query and entries. A script that pauses for approval is run again from the start, and a different search result can make it call a different tool (see [replay](#require-approval-for-some-calls)).

## What a script can do

A script is the body of an async function. It calls tools with `await <namespace>.<tool>(input)`, can use standard JavaScript (`Array`, `Map`, `JSON`, `Math`, `Date` and so on), and returns a JSON value.

```js
const events = await calendar.listEvents({ date: "2026-12-18" });
console.log("found", events.length);
const late = events.filter(event => event.start >= "12:00");
return late.map(event => event.title);
// → { result: ["Review"], logs: ["found 2"] }
```

- **Globals.** The only extra globals are your namespaces, `codemode` and a `console` whose output is captured into `logs` and reported as [progress](#hooks-and-inner-calls) as the script writes it. There is no `require`, `import`, `fetch`, `process` or `setTimeout`, and no file access. `eval` and `new Function` throw.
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

## Hooks and inner calls

From Beavory's point of view, a script is one tool call: `codemode`. Hooks follow that:

- `tool.prepare`, `tool.before`, `tool.start`, `tool.result` and `tool.end` run for the `codemode` call, not for the tools the script calls. A `tool.before` policy that blocks `sendEmail`, like the ones in [Example plugins](examples.md), does not stop a script from calling `mail.sendEmail`.
- A `tool.before` hook can still read the script in `event.payload.arguments.code` and deny the whole `codemode` call.
- Each inner call that runs is reported as progress of `codemode`, through `tool.progress` events (`toolExecutionId` is the `codemode` call's):

```ts
// payload.progress of each tool.progress event, for a script that called listEvents twice:
// { tool: "calendar.listEvents", seq: 0, status: "started" }
// { tool: "calendar.listEvents", seq: 0, status: "completed" }
// { tool: "calendar.listEvents", seq: 1, status: "started" }
// { tool: "calendar.listEvents", seq: 1, status: "completed" }
```

`seq` is the call's position in the script. `status` is `failed` when the tool throws or its result is rejected. When an inner tool that declares a `progressSchema` reports its own progress with `context.progress(value)`, it arrives as `{ tool, seq, progress: value }`. Show these in your UI to tell the user which tool the script is running. A call answered from a stored result after an approval does not run and emits nothing.

Lines the script writes to `console` arrive the same way as `{ logs }`, while the script runs. They are gathered and sent once they reach 8 KiB as JSON or after 100 ms, and always before the next call's status, so the order is kept. Reporting stops at the first line that would take the reported lines past 1,000,000 characters as JSON, so a script that logs a lot cannot flood a slow stream consumer; the result's `logs` is trimmed separately, as described above. A script that runs again after an approval reports only the lines written after the call it paused at.

`@beavory/code-mode` declares `codemode` in core's `ToolMap`, so with a typed Agent these progress values, the `{ result, logs }` or `{ error, logs }` output and the paused run's `CodeModePending` payload are typed without a cast:

```ts
import { tool } from "@beavory/core";

for await (const event of agent.stream("What is on my calendar today?")) {
  if (event.type !== tool.progress || event.payload.toolName !== "codemode") continue;
  const progress = event.payload.progress;
  if ("logs" in progress) for (const line of progress.logs) console.log("script:", line);
  else if ("status" in progress) console.log(progress.tool, progress.status);
}
```

An inner tool that declares a `contextSchema` reads `context.context` as it would when the Agent calls it: Code Mode parses the execution context with that schema at each call. Inner tools are not registered on the Controller, so admission does not check their `contextSchema` before the model runs. A context the schema rejects fails that call with `InvalidData`, which the script can catch.

So control inner calls in Code Mode's own options: a tool that needs a person's approval inside scripts goes in `requireApproval`, and a tool a script must never call does not go in `tools` at all.

## Require approval for some calls

List the paths that need a person's approval in `requireApproval`:

```ts
new CodeModePlugin({
  tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
  requireApproval: ["mail.sendEmail"],
});
```

The `codemode` description then tells the model that some calls pause, and those tools' declarations carry a `/** Requires approval. */` note. When a script reaches `mail.sendEmail`, the run suspends before the tool runs, the same way as for any [tool that asks a person](../docs/tools.md). `agent.generate()` returns `status: "suspended"`, and the interrupt's payload is a `CodeModePending` value with the exact input the script passed:

```ts
const outcome = await agent.generate("Email Ana my schedule for today.");
console.log(outcome.status);            // "suspended"
console.log(outcome.interrupt?.payload);
// → { tool: "mail.sendEmail", input: { to: "ana@example.com", subject: "Today", body: "Standup" }, kind: "approval" }
```

Show the payload to a person and resume with `{ approved: boolean }`:

```ts
if (outcome.status === "suspended" && outcome.interrupt) {
  for await (const event of agent.stream({ resume: { interrupt: outcome.interrupt, value: { approved: true } } })) {
    // Handle events as usual.
  }
}
```

In a [Session](../docs/sessions-and-threads.md), call `session.resume({ interrupt, value: { approved: true } })` instead.

- **Approved:** the tool runs and the script continues. If it reaches another call that needs approval, the run pauses again.
- **Declined:** the script ends, and the model gets `{ error: { name: "CodeApprovalDeclined", message: "The call to mail.sendEmail was declined." } }` as the `codemode` result. The agent's run continues, so the model can tell the user. Calls the script made before the pause stay done.
- **Invalid answer:** anything other than exactly `{ approved: boolean }` suspends again with the same payload plus an `invalidResponse` message, so your UI can show what went wrong.

### How a paused script continues

The script's process cannot wait for hours while a person decides, and your server may restart in between. So Code Mode does not keep it: on resume, it runs the script again from the start in a new process. Every call the script made before the pause was stored with its result. On the second run those calls return their stored results without running the tool again, and the first call without a stored result is the one the person answered.

That makes one rule important: **a script that can pause must be deterministic.** It has to call tools in the same order with the same inputs on every run. The approval is stored with the exact input the person saw. If the second run reaches that call with a different input, or calls a different tool there, the script ends with `CodeReplayDiverged` and the tool does not run:

```js
// Diverges: the body is different on the second run.
await mail.sendEmail({ to: "ana@example.com", subject: "Hi", body: String(Math.random()) });
// → after approval: { error: { name: "CodeReplayDiverged", message: "The call to mail.sendEmail has a different input than when the run paused. Scripts that pause must call tools in a fixed order with fixed inputs." } }
```

The `codemode` description tells the model not to let `Date.now()` or `Math.random()` decide which calls happen. Your part:

- Tool calls made before the pause are not run again, so a tool whose data changed in the meantime does not break the replay. `codemode.search` and `codemode.describe` are different: they are not stored and answer again from the current configuration, so a custom `ToolSearch` must return the same matches for the same query.
- Do not change the Code Mode configuration while approvals are pending. Calls are stored on every resume regardless, so completed calls never run twice.

### Inner tools that suspend on their own

A tool in `tools` that asks for input itself, with `context.suspend()` and a `responseSchema` (and a `payloadSchema` if it passes a payload), pauses the script the same way. The payload then has `kind: "suspension"`, the tool's own `payload` and its `responseJsonSchema`; answer it as that tool expects. See [Tools](../docs/tools.md) for writing such a tool.

### What approval costs

Calls are stored only when something can pause: `requireApproval` is set or a listed tool has `resume` or `responseSchema`. Then every inner call is saved in the Thread's plugin state through Beavory's tracked effects, which writes the Thread's checkpoint twice per call. The records last as long as the Thread, so long Threads with many calls grow storage. Pending approvals survive a restart only with persistent [storage](../integrations/storage.md).

When nothing can pause, calls run directly and nothing is stored. Then, if your process crashes while a script runs, Beavory runs `codemode` again on recovery and calls that already completed may run a second time. With stored calls, a completed call does not run again; a call that was running during the crash fails as recovery required.

## Run scripts in a sandbox

Each script runs in a new `node` process with Node's permission model (`--permission`: no file access, no child processes, no worker threads), code generation from strings disabled and a 128 MiB heap. Inside it, the script runs in a `node:vm` context with only your namespaces, `codemode` and `console`. Without a sandbox, that process is the host's own Node binary, started with an empty environment.

That is a guard against mistakes, not against an attacker. `node:vm` is not a security boundary, and a script that escapes it reaches a process that can still open network connections. To run model-written code you do not trust, pass a [sandbox](sandbox.md). One sandbox can serve both Workspace and Code Mode:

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

A sandbox you write yourself works with Code Mode when its processes have two-way stdio: `stdin` reaches the process and `stdout` comes back while it runs. See [Sandbox](sandbox.md).

The host kills the script's process on a timeout, an oversized value, a pending approval, or when the run is cancelled. If the host process itself dies while a script loops, the child can keep running until something outside stops it.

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

## Use Code Mode without the plugin

`createRunCode()` builds the same `codemode` tool for an Agent without a Controller plugin. It takes the same options:

```ts
import { Agent } from "@beavory/core";
import { createRunCode } from "@beavory/code-mode";

const runCode = createRunCode({ tools: { calendar: [listEvents, createEvent] } });
const agent = new Agent({ id: "assistant", model, tools: { codemode: runCode } });
```

It cannot pause: calls are never stored, so there is nothing to replay. `requireApproval` throws `InvalidConfiguration`, and a call to a tool that suspends rejects inside the script. A `sandbox` passed here is started on the first run instead of at initialization. `createRunCode()` returns a plain `Tool`, so an Agent without a `contextSchema` takes it; registered as `codemode`, its events and state still get the `ToolMap` types above.

## Choosing how to control inner calls

| You need | Use |
| --- | --- |
| A person approves some calls a script makes | `requireApproval` with `CodeModePlugin` |
| A tool asks the person for its own input | A tool with `context.suspend()` and `responseSchema`, listed in `tools`, with `CodeModePlugin` |
| A script must never call a tool | Leave it out of `tools` |
| Block or inspect the whole script | A `tool.before` hook on `codemode`, reading `arguments.code` |
| Show which tool a script is running | `tool.progress` events with `{ tool, seq, status }` |
| Show a script's console output as it runs | `tool.progress` events with `{ logs }` |
| Approval without a Controller plugin | Not possible; use `CodeModePlugin` |

## Related

| Goal | Start here |
| --- | --- |
| Choose and set up a sandbox | [Sandbox](sandbox.md) |
| Give the agent file and shell tools | [Workspace tools](workspace-tools.md) |
| Write tools with good schemas | [Tools](../docs/tools.md) |
| Answer suspended runs from a Session | [Sessions and threads](../docs/sessions-and-threads.md) |
| Keep pending approvals across restarts | [Storage](../integrations/storage.md) |
| Write your own plugin or hook | [Plugins and hooks](plugins-and-hooks.md) |

The [`@beavory/code-mode` README](../../../plugins/code-mode/README.md) has the full API: every option and default, the `search` and `describe` results, error names, progress events, limits, the replay rules and the `ToolSearch` interface.
