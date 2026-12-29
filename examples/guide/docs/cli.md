---
title: CLI
description: "Create a project, generate files, run graphs and open the playground with one command."
---

# CLI

`@beavory/cli` writes Beavory code for you and runs your graphs. `beavory new` creates a project that runs as soon as you install it, `beavory generate` adds a file such as an agent, a tool or a plugin, `beavory graph` lists, runs, resumes and draws the graphs your project registers, and `beavory dev` opens the [playground](playground.md) for the agents on your server.

The CLI is a development tool with a narrow job. It never adds packages to your project, never edits a file that already exists, and never registers what it generates: it writes new files and prints what to do next. It does not run or serve your application either, and `beavory dev` only connects to a server that is already running; you do that with `npm start` or your own server code.

## Quickstart

Create a project:

```npm
npx @beavory/cli new my-agent
```

The CLI asks a few questions. Press Enter to take the default (No, or backend 1):

```text
Configure my-agent. Type cancel or press Ctrl+C to stop.
Use Controller? (y/N): y
Use Session? (y/N): y
Storage backend?
  1. Memory
  2. libSQL
  3. PostgreSQL
  4. MongoDB
Choose backend [1]:

my-agent: Agent + Controller + Session + memory
Create project? (y/N): y
Created my-agent.

  cd my-agent
  npm install

Copy .env.example to .env and fill in the model and selected backend settings.
Then run: npm start -- "Hello!"
```

Follow the printed steps:

```sh
cd my-agent
npm install
cp .env.example .env   # then set OPENAI_API_KEY and OPENAI_MODEL
npm start -- "Hello!"
```

`npm start` compiles `src/` to `dist/` with TypeScript and runs `dist/main.js` with your `.env` loaded. With the answers above, it initializes a Controller, opens a Session with a new Thread, sends `Hello!` and streams the answer to your terminal as the model writes it. Without an argument, the prompt is `Say hello.`.

Until you confirm, nothing is written. `beavory new` does not install dependencies, call a model or connect to a database; those happen when you run `npm install` and `npm start`.

## When to use the CLI

| You want | Use |
| --- | --- |
| A new project that already runs, with the usual layout | `beavory new` |
| A new agent, tool, plugin or graph file in that layout | `beavory generate` |
| To run, resume or draw a graph without writing a script | `beavory graph` |
| To chat with your agents and see their runs in the browser | `beavory dev`, the [playground](playground.md) |
| To add Beavory to an application you already have, or to see every line yourself | [Installation](installation.md) and the [quick start](quick-start.md) |
| To serve agents over HTTP | Your own code with [`@beavory/server`](server/index.md). The CLI does not start servers. |

Generated code uses only the public API, so you can edit or delete any of it, and code you write by hand works the same.

## Run the CLI

You need Node.js 24.22.1 or newer. Run the CLI without installing it:

```sh
npx @beavory/cli new my-agent
npx @beavory/cli g tool search
```

Or install it once and call `beavory`:

```sh
npm install -g @beavory/cli
beavory new my-agent
```

The CLI is not a dependency of your project; `beavory new` does not add it. `beavory --help` prints every command and option, and `beavory --version` prints the CLI version. When a command fails, the CLI prints `beavory: <message>` on stderr and exits with status 1.

## Create a project

`beavory new <name>` creates the folder `<name>` in the current directory. The name must be lowercase kebab-case (`my-agent`, `support-bot-2`), at most 100 characters, and the folder must not exist yet. Otherwise the CLI stops before asking anything:

```text
beavory: Target already exists: my-agent
beavory: Use a lowercase kebab-case name, at most 100 characters (no paths or reserved device names).
```

### Answer the questions

The questions decide how much of Beavory the starter uses:

- **Use Controller?** No gives you an Agent alone, which answers one prompt per run. Yes wraps it in a [Controller](controller.md), which adds plugins and storage.
- **Use Session?** Asked only with a Controller. Yes talks to the Agent through a [Session](sessions/index.md) and streams the answer; No calls `generate()` on the Agent and prints the result.
- **Storage backend?** Asked only with a Controller. Memory keeps state in the process. libSQL, PostgreSQL and MongoDB store it in a database; see [Storage backends](#storage-backends).

Answer `y`, `yes`, `n` or `no`; an empty answer means No. Choose the backend by number; an empty answer means 1, Memory. Any other answer prints a hint and asks again. Before writing, the CLI prints a summary such as `my-agent: Agent + Controller + memory` and asks `Create project?`.

To stop, type `cancel`, press Ctrl+C or answer No to `Create project?`. The CLI prints `Project creation cancelled.` and writes nothing. If writing fails halfway, it removes the folder, so you can run the command again.

The questions read standard input, so a script can pipe the answers. The end of input cancels instead of choosing defaults, so give every answer, including the confirmation:

```sh
printf 'n\ny\n' | npx @beavory/cli new my-agent   # Agent only, then confirm
printf 'y\ny\n2\ny\n' | npx @beavory/cli new my-agent   # Controller, Session, libSQL
```

### Project structure

This is the project with every answer set to yes and a database:

```files
my-agent/
├── src/
│   ├── agents/
│   │   └── assistant.ts
│   ├── controllers/
│   │   └── main.ts
│   ├── sessions/
│   │   └── chat.ts
│   ├── main.ts
│   └── storage.ts
├── .env.example
├── .gitignore
├── package.json
├── README.md
└── tsconfig.json
```

`npm start` runs `src/main.ts`, which connects the other files. As the project grows, `beavory generate` adds more files next to these, such as `src/tools/`, `src/plugins/` and `src/graphs/`; see [Generate files](#generate-files).

Every project has these files:

| File | Contents |
| --- | --- |
| `package.json` | `"type": "module"`, `engines.node`, the `build`, `start` and `typecheck` scripts, and dependencies on `@beavory/core`, `@beavory/openai` and `zod`, with `typescript` and `@types/node` for development |
| `tsconfig.json` | Strict TypeScript with `module: "NodeNext"`, compiling `src/` to `dist/` |
| `.env.example` | `OPENAI_API_KEY=` and `OPENAI_MODEL=`, plus the variables of the chosen backend |
| `.gitignore` | `node_modules/`, `dist/` and every `.env` file except `.env.example`; database files for libSQL |
| `README.md` | How to run the project and serve it over HTTP |
| `src/agents/assistant.ts` | `createAssistantAgent(model)`, the same file `beavory g agent assistant` writes |
| `src/main.ts` | The entry point `npm start` runs |

Your answers add more:

| Answer | Adds |
| --- | --- |
| Controller | `src/controllers/main.ts` with `createMainController()`, and a `src/main.ts` that initializes the Controller and disposes it in `finally` |
| Session | `src/sessions/chat.ts` with `createChatSession()`, and a `src/main.ts` that creates a Session and a Thread titled `First conversation`, sends your prompt with `followUp()` and streams the answer |
| libSQL, PostgreSQL or MongoDB | `src/storage.ts`, which opens the connection and returns the storage plugin with a `close()` function; the backend package and its driver in `package.json`; the backend's variables in `.env.example`; a note in `README.md` |

`src/main.ts` reads `OPENAI_API_KEY` and `OPENAI_MODEL`, and throws `Set OPENAI_API_KEY and OPENAI_MODEL in .env.` when either is missing. It joins the command-line arguments into the prompt, so `npm start -- "What is Beavory?"` sends `What is Beavory?`. Without a Session, it calls `generate()` and throws when the outcome's `status` is not `completed`. With a Session, it rejects a run that ends with status `failed` or `cancelled`, or that suspends to wait for an answer, so the process exits with an error instead of waiting.

Run `npm run typecheck` to check types without building, and `npm run build` to compile only.

### Storage backends

A backend project needs its connection settings in `.env` before `npm start`:

| Backend | Variables | Notes |
| --- | --- | --- |
| libSQL | `LIBSQL_PATH`, preset to `./state.db` | The database is a local file. `.gitignore` excludes `*.db` and `*.db-*`. |
| PostgreSQL | `POSTGRES_URL` | Tables go into the `beavory` schema. The database user needs permission to create that schema and its tables. |
| MongoDB | `MONGODB_URL`, and `MONGODB_DATABASE`, preset to `beavory` | The deployment must support transactions: a replica set or a sharded cluster. |

`src/storage.ts` throws `Set ... in .env.` when a variable is empty. `src/main.ts` owns the connection: it creates it before the Controller and closes it after `controller.dispose()`, in `finally`, even when the run fails.

Each `npm start` creates a new Session and Thread. With a database, earlier conversations stay stored, but the starter does not reopen them. To continue one, restore its Session by ID; see [Storage](../integrations/storage.md).

## Generate files

`beavory generate <kind> <name>` writes one new file. `g` is short for `generate`:

```sh
npx @beavory/cli g agent researcher
npx @beavory/cli g tool web-search
```

```text
Created src/agents/researcher.ts. Import and use it in your project.
Created src/tools/web-search.ts. Import and use it in your project.
```

Every generator follows the same rules:

- **Run it from the project root.** The CLI checks that the current folder has a valid `package.json`; otherwise it stops with `Run generators from a project root containing a valid package.json.` It does not check that the project uses Beavory, so you can generate into any project that has the packages the file imports.
- **One kind, one folder.** The file goes to `src/<kind>s/<name>.ts`: `src/agents`, `src/tools`, `src/controllers`, `src/sessions`, `src/plugins` or `src/graphs`. Missing folders are created.
- **Names are lowercase kebab-case.** The name becomes the file name and the ID inside the file, and its PascalCase or camelCase form names the export: `web-search` gives `webSearchTool`, `audit-log` gives `AuditLogPlugin`.
- **Nothing is overwritten.** If the file exists, the command fails with `EEXIST: file already exists` and leaves it as it is.
- **Nothing is registered.** The CLI does not edit `src/main.ts` or any other file. Import the new export and pass it where it belongs yourself.

| Kind | Writes | Export | Use it by |
| --- | --- | --- | --- |
| `agent` | `src/agents/<name>.ts` | `create<Name>Agent(model)` returns an `Agent` typed with its ID | Calling it with a model, such as an `OpenAIChat` |
| `tool` | `src/tools/<name>.ts` | `<name>Tool`, made with `createTool()` | Adding it to an Agent's `tools` |
| `controller` | `src/controllers/<name>.ts` | `create<Name>Controller({ agent, plugins? })` returns a `Controller` typed by its Agent | Calling `initialize()` before use and `dispose()` when done |
| `session` | `src/sessions/<name>.ts` | `create<Name>Session(controller, options?)` returns a `Promise` of a `Session` typed by the Controller's Agent | Passing an initialized Controller |
| `plugin` | `src/plugins/<name>.ts` | `<Name>Plugin`, a class implementing `Plugin` | Passing an instance to a Controller's `plugins` |
| `graph` | `src/graphs/<name>.ts` | `<name>Graph`, a `Graph` | Registering it on a `Beavory` runtime or calling `run()` |

`--type` and `--event` apply only to plugins. Any other kind stops with `--type and --event are only supported for plugins.`, and an unknown kind with `Unsupported component kind: <kind>.`.

### Agents

```ts
import { Agent, type ModelSelection } from "@beavory/core";

export function createResearcherAgent(model: ModelSelection) {
  return new Agent({ id: "researcher", model, instructions: "You are a helpful assistant." });
}
```

The Agent ID is the name you gave. Agent IDs must be unique in a process, so call the factory once and share the Agent. Replace the instructions, and add `tools` to the options. The factory takes the model as an argument, so several Agents can share one model connection. It has no return type annotation, so the Agent keeps the types TypeScript infers from its options: its ID and, once you add them, its `tools` and `contextSchema`.

### Tools

```ts
import { createTool } from "@beavory/core/tool";
import { z } from "zod";

export const webSearchTool = createTool({
  name: "web-search",
  description: "TODO: Describe this tool.",
  inputSchema: z.object({ input: z.string() }),
  execute: ({ input }) => {
    // TODO: Implement the tool using the validated input.
    return { input };
  },
});
```

The template echoes its input. Write a `description` that tells the model when to call the tool, replace `inputSchema` with the arguments you need and implement `execute`. Then add it to an Agent: the key in `tools` is the name the model sees, for example `tools: { web_search: webSearchTool }`. See [Tools](agents/tools.md).

### Controllers and Sessions

```ts
import { Controller, type Agent, type Plugin } from "@beavory/core";

// A accepts any Agent, like Controller itself, and keeps that Agent's types.
export function createMainController<A extends Agent<any, any, any>>(options: { agent: A; plugins?: readonly Plugin[] }) {
  return new Controller({ id: "main", ...options });
}
```

```ts
import type { Agent, Controller, SessionOptions } from "@beavory/core";

// A keeps the Agent's types on the Session that createSession returns.
export function createChatSession<A extends Agent<any, any, any>>(controller: Controller<A>, options: SessionOptions = {}) {
  return controller.createSession(options);
}
```

Use them together like this:

```ts
import { createMainController } from "./controllers/main.js";
import { createChatSession } from "./sessions/chat.js";

const controller = createMainController({ agent });
await controller.initialize();
const session = await createChatSession(controller, { scope: { userId: "user-42" } });
await session.thread.create({ title: "Conversation" });
// Subscribe to the session, then send messages with session.followUp().
```

Both factories are generic over the Agent, so the Controller and its Sessions keep the Agent's types: when the Agent has a `contextSchema`, `session.followUp()` requires a matching `context`, and tool events are typed by the Agent's tools. You never write the type argument; TypeScript infers it from the `agent` you pass.

Without an `id` in the options, each call creates a Session with a new ID. A Session needs a Thread before you send it messages: create one, as above, or pass `threadId` in the options to create and select one at once. See [Sessions](sessions/index.md).

### Plugins

`--type` chooses one of six templates. All of them implement the same `Plugin` interface; they differ in what `setup()` registers:

| `--type` | `setup()` | Constructor |
| --- | --- | --- |
| `basic` (default) | Nothing yet: a `TODO` | None |
| `tool` | `beavory.tools.register(tool)` | A `Tool` |
| `hook` | `beavory.hook(<event>, handler)` | None. Needs `--event`. |
| `provider` | `beavory.models.register(provider)` | A `ModelProviderRegistration` |
| `storage` | `beavory.storage.register(backend)` | A `StorageBackend` |
| `capability` | `beavory.registry.register(kind, id, value)` | A capability kind and value |

A hook plugin needs `--event` with a built-in event name, such as `tool.before` or `context.prepare`:

```sh
npx @beavory/cli g plugin guard --type hook --event tool.before
```

```ts
import type { Plugin, PluginContext } from "@beavory/core";

export class GuardPlugin implements Plugin {
  readonly id = "guard";

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.hook("tool.before", (event) => {
      // TODO: Handle this lifecycle event.
    });
  }
}
```

The handler depends on what kind of event you chose. For an event that transforms its payload, such as `context.prepare`, `input.prepare` or `tool.result`, the handler returns `event.payload` unchanged, so the plugin changes nothing until you edit it. For other events, the handler does nothing: a notification such as `tool.start` only watches, and a decision such as `tool.before` lets the run continue when the handler returns nothing.

`--type hook` without `--event` stops with `Hook plugins require --event <event>.`, an unknown event with `Unsupported hook event: <event>.`, and `--event` on another type with `--event is only supported for hook plugins.`. [Events and hooks](../reference/events-and-hooks.md) lists every event; [Plugins and hooks](../plugins/plugins-and-hooks/index.md) explains what a hook can return.

The comment in each template is a reminder: resources the plugin creates itself, such as a timer or a file handle, should be released with `beavory.defer()`. Objects you pass into the constructor, such as a storage backend, stay yours to close.

### Graphs

```sh
npx @beavory/cli g graph review
```

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

export const reviewGraph = new Graph({ id: "review", state: { topic: last(z.string().optional()), summary: last(z.string().optional()) } })
  .node("prepare", (state) => ({ topic: state.topic ?? "review" }))
  .node("finish", (state) => ({ summary: `Finished ${state.topic}` }))
  .edge("prepare", "finish")
  .edge("finish", END)
  .start("prepare");
```

A generated project does not include `@beavory/graph`, so this command prints what to do instead of changing your project:

```text
Created src/graphs/review.ts.
Install @beavory/graph: npm install @beavory/graph
Then register it in src/index.ts with a store: new Beavory({ agents: [...], graphs: [{ graph: reviewGraph, store: new MemoryGraphStore() }] }) (MemoryGraphStore from @beavory/graph; use a database graph store to keep runs)
```

`Beavory` comes from `@beavory/server`, which you also install. The next section shows the full `src/index.ts`. [Graphs](graph/index.md) explains how to give the nodes real work, such as calling an Agent.

## Run graphs

`beavory graph` works with the graphs your project registers, so you can try one without writing a script for it.

### Set up graph commands

`beavory graph` runs the graphs your project registers. It needs a `src/index.ts` whose default export is a `Beavory` runtime:

```npm
npm install @beavory/graph @beavory/server
```

```ts
// src/index.ts
import { Beavory } from "@beavory/server";
import { createLibsqlGraphStore } from "@beavory/libsql/graph";
import Database from "libsql";
import { reviewGraph } from "./graphs/review.js";

const database = new Database("./graphs.db");

export default new Beavory({
  graphs: [{ graph: reviewGraph, store: await createLibsqlGraphStore({ database }) }],
});
```

This example keeps runs in a libSQL file (install `@beavory/libsql libsql@0.5.29`), so that `resume` and `runs` can find them; the [store section](#memory-and-database-stores) explains why. You can register Agents and Controllers in the same runtime and serve it over HTTP as well; see [Server](server/index.md).

How a graph command runs:

- Run it from the project root. It loads `.env` from the current folder if there is one, then imports `src/index.ts` directly from source. You do not need to build first, and relative `.js` imports resolve to the `.ts` files.
- It uses the `@beavory/server` and `@beavory/graph` installed in your project, not copies of its own. If one is missing, it tells you which to install.
- The graph runs in that process, so Agent nodes make real model requests.
- When the command finishes, it calls `beavory.shutdown()` and exits, even if a database connection is still open.

### List and draw

```sh
npx @beavory/cli graph list
```

```text
review  prepare, finish
```

Each line is a graph ID and its node names. With no graphs registered, it prints `No graphs registered.`.

```sh
npx @beavory/cli graph draw review
npx @beavory/cli graph draw review -o review.mmd
```

`draw` prints the graph as a Mermaid flowchart, or writes it to the file and prints `Wrote review.mmd`. Paste the text into a Mermaid viewer to see the nodes and edges.

### Run

Pass the input state as JSON with `--input`, or from a file with `--input-file`; exactly one of them is required:

```sh
npx @beavory/cli graph run review --input '{"topic":"pricing"}'
```

The CLI prints the run ID, each step with the nodes it runs, and each node as it finishes. A completed run ends with the final state:

```text
run 5ef4538c-bc03-4fee-ade1-7737fa033091
step 0: prepare
  prepare done
step 1: finish
  finish done
completed
{
  "topic": "pricing",
  "summary": "Finished pricing"
}
```

A node that calls `ctx.progress(value)` adds a line such as `  write progress {"words":3}`. A failed run prints `failed: <code>: <message>` and exits with status 1; a run stopped by Ctrl+C or a stop signal is stored as `cancelled`, prints `cancelled: <reason>` and exits with status 1 too, and so does a run that reached the step limit, with `stopped: GraphStepLimit`. Input that does not fit the graph's state is rejected before the run starts, with the reason, such as `beavory: Unknown state field: bad`.

### Resume a paused run

When a node waits for a person, the run suspends. Take a `publish` graph whose `write` node drafts a post and whose `approve` node waits for `{ approved: boolean }`; [Graphs](graph/index.md) shows how a node waits. Its run prints each pending interrupt with its ID and payload, and the command that answers it:

```text
run ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e
step 0: write
  write done
step 1: approve
suspended ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e
  1:approve  {"draft":"Post about pricing"}
Resume with: beavory graph resume publish ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e --answer '<json>'
```

Answer with JSON that matches the interruption's response schema:

```sh
npx @beavory/cli graph resume publish ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e --answer '{"approved":true}'
```

The run continues from where it paused, prints the same kind of progress and ends with its state. With one pending interrupt, `--answer` goes to it. A resume must answer every pending interrupt, so when several are pending, pass one object keyed by interrupt ID, such as `--answer '{"1:approve":{"approved":true},"1:legal":{"approved":false}}'`. `--interrupt <id>` names the interrupt the answer is for; it is accepted only when that interrupt is the only one pending, and with several pending the CLI refuses it (`This run has several interrupts (...) and a resume answers them all`), because a resume cannot leave some unanswered. A run that is no longer suspended is rejected, for example `beavory: Run ... is completed, not suspended`.

### Retry a failed run or recover a crashed one

A run that failed, for example because a service a node calls was down, can be retried from the step that failed. A run whose process died, for example killed in the middle of a node, stays `running`; once its 5-minute lease expires, it can be continued the same way, from the step after its last stored one:

```sh
npx @beavory/cli graph recover publish ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e
```

It prints like `run`. A run whose lease is still live, or that completed, stopped or was cancelled, is rejected with `GraphRunConflict`; see [Recover a failed or crashed run](../reference/graph.md#recover-a-failed-or-crashed-run).

### List runs

```sh
npx @beavory/cli graph runs publish
npx @beavory/cli graph runs publish --status suspended
npx @beavory/cli graph runs publish --limit 20 --cursor <cursor>
```

```text
ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e  suspended  2026-12-18T08:53:46.010Z
```

Each line is a run ID, its status and when it was created, newest created first. `--status` filters by `running`, `suspended`, `completed`, `stopped`, `failed` or `cancelled`. `--limit` sets the page size (1 to 200). When there are more runs, the last line is `Next cursor: <cursor>`; pass that value as `--cursor` to print the next page. A cursor belongs to one graph and one `--status`: repeat the same `--status` with it, or the CLI rejects it with `Cursor belongs to another query`. `--limit` may change between pages.

### Memory and database stores

Every graph command starts a new process and ends it when it finishes. A `MemoryGraphStore` keeps runs in that process, so they are gone when `run` returns. `run` works with any store, but `resume`, `recover` and `runs` need runs that outlive the process. With a memory store, the CLI says so:

```text
This graph uses MemoryGraphStore, so its runs end with the process. Register a persistent GraphStore to resume, recover or list runs from the CLI.
```

Register a database store for any graph you want to resume from the CLI: `createLibsqlGraphStore`, `createPostgresqlGraphStore` or `createMongoDBGraphStore`, from the `/graph` entry of each database package. See [Graphs](graph/index.md) and the [graph store reference](../reference/graph.md#database-stores).

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| `Run generators from a project root containing a valid package.json.` | You ran `generate` in a subfolder. Run it where `package.json` is. |
| `EEXIST: file already exists, open '...'` | The file exists. Choose another name, or delete the file first. |
| `Expected src/index.ts with a default Beavory export` | `beavory graph` needs `src/index.ts`. Create it as in [Run graphs](#set-up-graph-commands). |
| `src/index.ts must default-export a Beavory instance` | The file exists, but its default export is not a `Beavory` from `@beavory/server`. |
| `Install @beavory/server: npm install @beavory/server` | The project does not have the server package. Install it in the project. |
| `Install @beavory/graph in this project to run graphs` | The project does not have the graph package. Install it in the project. |
| `Graph not found: <id>` | No registered graph has that ID. Check `beavory graph list`. |
| `Pass exactly one of --input or --input-file` | `run` needs the input state, once. |
| `Run not found: <runId>. This graph uses MemoryGraphStore, ...` | The run ended with the process that started it. Register a database store. |

## Next

| Goal | Start here |
| --- | --- |
| Understand the generated Agent and its options | [Agents](agents/index.md) |
| Fill in a generated tool | [Tools](agents/tools.md) |
| Fill in a generated plugin | [Plugins and hooks](../plugins/plugins-and-hooks/index.md) |
| Use the generated Controller and Session | [Controller](controller.md), [Sessions](sessions/index.md) |
| Store conversations in a database | [Storage](../integrations/storage.md) |
| Build a real graph | [Graphs](graph/index.md) |
| Serve the project over HTTP | [Server](server/index.md) |
| Chat with your agents in the browser | [Playground](playground.md) |
| Every graph command and flag | [Reference: Graph CLI](../reference/graph.md#cli) |
| Template maintenance and source layout | [CLI README](../../../packages/cli/README.md) |
