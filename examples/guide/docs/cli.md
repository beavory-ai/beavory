---
title: CLI
description: Generate a runnable Tessar project with @tessar/cli, add agents, tools, plugins and graphs to it, and run registered graphs.
---

# CLI

`@tessar/cli` writes Tessar code for you. `tessar new` creates a project that already runs, and `tessar generate` adds files such as agents, tools and plugins to it. The CLI only writes files: it never runs or serves your project, and it never installs packages.

## Quickstart

```sh
npx @tessar/cli new my-agent
cd my-agent
npm install
cp .env.example .env   # then set OPENAI_API_KEY and OPENAI_MODEL
npm start -- "Hello!"
```

The wizard asks whether to include a [Controller](controller.md). If you say yes, it also asks about a [Session](sessions-and-threads.md) and a storage backend (memory, libSQL, PostgreSQL or MongoDB). It shows a summary and writes nothing until you confirm; type `cancel` or press Ctrl+C to stop.

`npm start` compiles the project and sends your prompt to the model once. `npm run typecheck` checks types.

To skip `npx`, install the CLI globally with `npm install -g @tessar/cli` and run `tessar new my-agent`.

## When to use it

Use the CLI when you start a new project or want a file that follows the usual layout. If you already have an application, or want to see every line, follow the [quick start](quick-start.md) instead: the generated code uses the same public API.

## Pick a storage backend

If you chose libSQL, PostgreSQL or MongoDB, `.env.example` lists the extra connection variables. Set them in `.env` before `npm start`. The generated code opens the connection and closes it after the Controller shuts down. MongoDB must support transactions (a replica set or sharded cluster). See [Storage](../integrations/storage.md).

## Add files to a project

Run generators from the project root. `g` is short for `generate`:

```sh
tessar g agent researcher
tessar g tool search
tessar g plugin guard --type hook --event tool.before
```

Each command writes one file under `src/`, for example `src/tools/search.ts`. Generators never overwrite a file, never edit existing files and never register what they create: import the new export and pass it to your Agent or Controller yourself. Names use lowercase kebab-case.

The other kinds are `controller`, `session` and `graph`. `tessar g graph review` also prints the command to install `@tessar/graph` and the line that registers the graph in `src/index.ts`. The [CLI README](../../../packages/cli/README.md) lists every kind, plugin template type and generated factory signature.

## Run graphs

`tessar graph` lists, runs, resumes and draws the graphs registered in `src/index.ts`:

```sh
tessar graph list
tessar graph run review --input '{"topic":"pricing"}'
```

Graphs run in your project's process, so Agent steps make real model calls. See [Graphs](graph.md) to build one and the [graph reference](../reference/graph.md#cli) for every command and flag.

## Serve over HTTP

The CLI does not start a server. To serve agents over HTTP and SSE, install `@tessar/server` and start it from your own code. See [Server](server/index.md).

## Next

| Goal | Start here |
| --- | --- |
| Understand the generated Agent | [Agents](agents.md) |
| Fill in a generated tool | [Tools](tools.md) |
| Fill in a generated plugin | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Use the generated Session | [Sessions and threads](sessions-and-threads.md) |
| Store data in a database | [Storage](../integrations/storage.md) |
| See every command and template | [CLI README](../../../packages/cli/README.md) |
