---
title: Tools and search
description: "Group tools into namespaces, and help the model find the right one."
---

# Tools and search

With Code Mode the model does not see all your tools. It searches for them, so names and descriptions matter.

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

`codemode.search(query)` resolves to at most 10 matches, best first. With the calendar namespace from the [quickstart](index.md#quickstart) plus a `createEvent` tool:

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
- Return the same matches for the same query and entries. A script that pauses for approval is run again from the start, and a different search result can make it call a different tool (see [replay](suspend-and-resume.md#require-approval-for-some-calls)).
