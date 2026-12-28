---
title: Code Mode
description: CodeModePlugin, createRunCode, tool search, approval payloads and errors of @beavory/code-mode.
---

# Code Mode

`@beavory/code-mode` gives the model one tool, `codemode`, that runs a JavaScript script calling your other tools. This page lists the API; [Code Mode](../plugins/code-mode/index.md) in the plugin guides explains when to use it.

## Usage example

```ts
import { Controller } from "@beavory/core";
import { CodeModePlugin } from "@beavory/code-mode";

const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new CodeModePlugin({
      tools: { calendar: [listEvents, createEvent] },
      requireApproval: ["calendar.createEvent"],
    }),
  ],
});
await controller.initialize();
```

## new CodeModePlugin()

```ts
new CodeModePlugin(options: CodeModeOptions)
```

Registers the `codemode` tool. One per Controller: a second one, or another tool named `codemode`, fails with `RegistrationConflict`. Invalid options throw `InvalidConfiguration`.

| `CodeModeOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `tools` (required) | `Readonly<Record<string, readonly Tool[]>>` | | Namespace to its tools. A script calls a tool by its path, `<namespace>.<toolName>(input)`. |
| `requireApproval` | `readonly string[]` | none | Paths of the tools whose calls need a person's approval. |
| `pinned` | `readonly string[]` | none | Paths whose declarations always appear in the description, so the model can call them without searching. |
| `search` | `ToolSearch` | a new `KeywordToolSearch` | Ranks tools for `codemode.search()`. |
| `timeoutMs` | `number` | `60000` | Time for one run of a script; each replay has its own. |
| `transformResult` | `(result: JsonValue) => JsonValue` | none | Changes a script's result before the model reads it, for example with [`truncateResult()`](#truncateresult). |
| `sandbox` | [`Sandbox`](sandbox.md) or `({ scope }) => Sandbox` | none | Runs scripts with this sandbox's `node`. Without one they run in a Node child process on the host. A function gives each Session scope, such as a user, its own sandbox, which the plugin closes. |

## createRunCode()

```ts
createRunCode(options: CodeModeOptions): Tool
```

The same tool without the plugin, for `Agent.tools`. It takes one `sandbox`, not a function, and it cannot pause: a function and `requireApproval` throw `InvalidConfiguration`, and a call to a tool that suspends rejects inside the script.

## Script API

What a script can call besides your tools. Neither call is a tool call: they read configuration, emit no progress and are not stored for replay.

### codemode.search()

```ts
codemode.search(query: string): Promise<{
  results: { path: string; description: string; requiresApproval?: true; score: number }[];
  total: number;
  truncated: boolean;
}>
```

At most 10 tools, best first. `total` counts every match. An empty query returns no results; one longer than 1,000 characters rejects.

### codemode.describe()

```ts
codemode.describe(target: string): Promise<string>
```

The TypeScript declaration of a namespace or a tool path. An unknown target returns a text that points to `codemode.search()`.

## Script result

A completed run returns `{ result, logs }` to the model, and a failed one `{ error: { name, message, line? }, logs }`. While it runs, `codemode` reports `tool.progress` values: `{ tool, seq, status }` with `status` `"started"`, `"completed"` or `"failed"`, `{ tool, seq, progress }` for an inner tool's progress, and `{ logs }` for console lines.

## CodeModePending

The payload of the interrupt a paused run raises, for your approval UI.

| `kind` | Fields | Answer with |
| --- | --- | --- |
| `"approval"` | `tool`, `input`, `invalidResponse?` | `{ approved: boolean }` |
| `"suspension"` | `tool`, `input`, `payload`, `responseJsonSchema`, `invalidResponse?` | What the inner tool expects. |

`tool` is the call's path. An answer that does not fit suspends again with `invalidResponse` saying why. After the answer the script runs again from the start: finished calls return their stored result, so a script that can pause must call the same tools with the same inputs.

## ToolSearch

The interface behind `codemode.search()`. Implement it to rank tools with embeddings or a search service.

### search()

```ts
search(query: string, entries: readonly ToolSearchEntry[]): ToolSearchMatch[] | Promise<ToolSearchMatch[]>
```

`ToolSearchEntry` is `{ path, namespace, name, description, inputJsonSchema, outputJsonSchema? }` and `ToolSearchMatch` is `{ path, score }`. Return the same matches for the same query and entries. Code Mode drops unknown paths, sorts by score and keeps the first 10.

## new KeywordToolSearch()

```ts
new KeywordToolSearch()
```

The default `ToolSearch`: BM25F keyword ranking over names, namespaces, descriptions and schema properties, with stemming, prefix and one-typo matching. It matches ASCII words only. It indexes an entries array on its first search, so do not change the array afterwards.

## truncateResult()

```ts
truncateResult(value: JsonValue, options?: TruncateOptions): JsonValue
```

Shrinks a JSON value to about `maxTokens * 4` characters (`maxTokens` defaults to 6000) and keeps it valid JSON, with a `--- TRUNCATED ---` marker that says how much was dropped. The input is not changed. A `maxTokens` that is not a positive safe integer throws `InvalidConfiguration`.

## Errors

Failures the model reads as `error.name`:

| Name | When |
| --- | --- |
| `CodeTimeout` | The script ran longer than `timeoutMs`. |
| `CodeValueTooLarge` | The code, an input or a result is over 1,000,000 characters as JSON. |
| `CodeApprovalDeclined` | A person declined a call. Calls already made stay done. |
| `CodeReplayDiverged` | On replay the script made a different call than before the pause. |
| `UnsupportedToolResult` | An inner tool returned something a script cannot receive. |
| `InvalidData` | A tool's result does not match its `outputSchema`, or the context its `contextSchema`. |

Failures of the tool itself are `BeavoryCodeModeError`, a [`BeavoryError`](errors.md): `InvalidConfiguration`, `CodeExecutorExited` when the script's process ended unexpectedly and `CodeExecutorInvalidMessage` when it sent a malformed message.

## Related

- [Code Mode guide](../plugins/code-mode/index.md)
- [Sandbox](sandbox.md)
- [createTool](create-tool.md)
