---
title: Scaffold a project with the CLI
description: Create a Tessar project and generate agents, tools, controllers, sessions and plugins with @tessar/cli.
---

# Scaffold a project with the CLI

Goal: generate a runnable project, then add files to it.

Prerequisites: Node.js 24.22.1 or newer. The generated code follows the concepts in [Agents](../concepts/agents.md) and [Tools](../concepts/tools.md).

## 1. Create a project

```sh
npx @tessar/cli new my-agent
```

Or install it globally and run `tessar new my-agent`. The wizard asks whether to include a Controller. With a Controller, it asks about a Session and a storage backend: memory, libSQL, PostgreSQL or MongoDB. Confirm the summary before files are written. Type `cancel`, press Ctrl+C or decline to stop without creating anything.

## 2. Install and configure

```sh
cd my-agent
npm install
```

Copy `.env.example` to `.env`, then set your API key and model. Backend projects list extra connection variables there. Creating a project does not install dependencies or connect to a database.

## 3. Check it works

```sh
npm start -- "Your prompt"
npm run typecheck
```

`npm start` makes one model request through your selected setup.

While you work, run `npm run dev`. It runs `src/main.ts`, and runs it again whenever you change a file in `src/` or `.env`. After the script finishes, it waits for your next change. Stop it with Ctrl+C. To run another file, use `npx @tessar/cli dev scripts/seed.ts`.

## 4. Generate files

Run from the project root:

```sh
tessar g agent researcher
tessar g tool search
tessar g controller main
tessar g session chat
tessar g plugin guard --type hook --event tool.before
tessar g graph review
```

`g` is short for `generate`. Files go to `src/agents`, `src/tools`, `src/controllers`, `src/sessions`, `src/plugins` and `src/graphs`. Import them yourself: generators neither register files, nor edit existing ones, nor install packages. `g graph` prints the `@tessar/graph` install command and the line that registers the graph.

A generated Session factory receives an initialized Controller and optional `SessionOptions`, and creates the Session with `controller.createSession()`. Create or select a thread before submitting follow-ups.

## 5. Run a server

To serve the project over HTTP, install `@tessar/server`, export a `Tessar` runtime from `src/index.ts` and run `npx @tessar/cli server`. Like `dev`, it restarts when `src/` or `.env` changes. See [Serve agents over HTTP](server.md).

## 6. Run graphs

`tessar graph` lists, runs, resumes and draws the graphs registered in `src/index.ts`. See [Run graphs from the CLI](graph.md#7-run-graphs-from-the-cli).

## Next steps

- The [CLI README](../../../packages/cli/README.md) documents plugin templates and lifecycle responsibilities.
- Add [persistent storage](storage.md) to a generated Controller.
