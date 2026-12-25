---
title: CLI overview
description: "What the CLI creates and runs, and how to call it."
---

# CLI overview

`@beavory/cli` writes Beavory code for you and runs your graphs. `beavory new` creates a project that runs as soon as you install it, `beavory generate` adds a file such as an agent, a tool or a plugin, and `beavory graph` lists, runs, resumes and draws the graphs your project registers.

The CLI is a development tool with a narrow job. It never adds packages to your project, never edits a file that already exists, and never registers what it generates: it writes new files and prints what to do next. It does not run or serve your application either; you do that with `npm start` or your own server code.

## Quickstart

Create a project:

```sh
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
| To add Beavory to an application you already have, or to see every line yourself | [Installation](../installation.md) and the [quick start](../quick-start.md) |
| To serve agents over HTTP | Your own code with [`@beavory/server`](../server/index.md). The CLI does not start servers. |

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

## Troubleshooting

| Message | Cause and fix |
| --- | --- |
| `Run generators from a project root containing a valid package.json.` | You ran `generate` in a subfolder. Run it where `package.json` is. |
| `EEXIST: file already exists, open '...'` | The file exists. Choose another name, or delete the file first. |
| `Expected src/index.ts with a default Beavory export` | `beavory graph` needs `src/index.ts`. Create it as in [Run graphs](graphs.md#set-up-graph-commands). |
| `src/index.ts must default-export a Beavory instance` | The file exists, but its default export is not a `Beavory` from `@beavory/server`. |
| `Install @beavory/server: npm install @beavory/server` | The project does not have the server package. Install it in the project. |
| `Install @beavory/graph in this project to run graphs` | The project does not have the graph package. Install it in the project. |
| `Graph not found: <id>` | No registered graph has that ID. Check `beavory graph list`. |
| `Pass exactly one of --input or --input-file` | `run` needs the input state, once. |
| `Run not found: <runId>. This graph uses MemoryGraphStore, ...` | The run ended with the process that started it. Register a database store. |

## In this section

| Page | What it covers |
| --- | --- |
| [Create a project](create.md) | Start a project that runs as soon as it is installed. |
| [Generate files](generate.md) | Add agents, tools, Controllers, Sessions, plugins and graphs. |
| [Run graphs](graphs.md) | List, draw, run, resume and recover graphs from the terminal. |

## Next

| Goal | Start here |
| --- | --- |
| Understand the generated Agent and its options | [Agents](../agents/index.md) |
| Fill in a generated tool | [Tools](../agents/tools/index.md) |
| Fill in a generated plugin | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Use the generated Controller and Session | [Controller](../controller/index.md), [Sessions](../sessions/index.md) |
| Store conversations in a database | [Storage](../../integrations/storage.md) |
| Build a real graph | [Graphs](../graph/index.md) |
| Serve the project over HTTP | [Server](../server/index.md) |
| Every graph command and flag | [Reference: Graph CLI](../../reference/graph.md#cli) |
| Template maintenance and source layout | [CLI README](../../../../packages/cli/README.md) |
