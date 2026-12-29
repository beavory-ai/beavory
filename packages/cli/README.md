# @beavory/cli

Create Beavory projects and project-local TypeScript files, and run registered graphs. The CLI is a development tool: it never adds packages to your project, and it does not run or serve your project. `beavory dev` opens a web playground for the agents on your running server. Requires Node.js 24.22.1 or newer.

CLI validation and scaffolding errors use `BeavoryCLIError`, extending core's
`BeavoryError`. Core is installed as a runtime dependency of the CLI. Native
filesystem and library failures retain their original errors; contextual project
validation errors keep the original failure as `cause`. Errors still print to
stderr with a nonzero exit status.

```sh
npm install -g @beavory/cli
beavory new my-agent
```

`new` asks whether to include a Controller, then optionally a Session and a storage
backend. Choose Memory, libSQL, PostgreSQL or MongoDB. Session and backend choices
are shown only when Controller is enabled. Review the configuration and confirm
before the CLI creates any files. Answer `y`/`n` and choose the backend by number;
type `cancel`, press Ctrl+C or decline confirmation to leave the target untouched.

After creation:

```sh
cd my-agent
npm install
```

With your Beavory server running, open the playground:

```sh
beavory dev [--url http://127.0.0.1:4117] [--port 4118] [--host 127.0.0.1]
```

It serves a web page and passes its `/api` requests on to your server. A `--host`
other than this machine needs `server.auth` on the server. `BROWSER=none` keeps it
from opening a browser. The page is built from `apps/playground` into
`dist/playground-page`. See the
[Playground guide](../../examples/guide/docs/playground.md).

Without a global installation, use `npx @beavory/cli new my-agent` or
`npx @beavory/cli g <kind> <name>`.

`beavory g graph <name>` writes `src/graphs/<name>.ts`. It does not install
`@beavory/graph` or register the graph; it prints the install command and the line
to add to `src/index.ts`.

Copy `.env.example` to `.env`, set `OPENAI_API_KEY` and `OPENAI_MODEL`, then run:

```sh
npm start -- "Hello!"
npm run typecheck
```

The starter compiles with TypeScript and runs one prompt using OpenAIChat through
the selected Agent/Controller/Session setup. Session projects create a conversation
thread. Backend projects include connection configuration, the storage plugin and
cleanup for their owned connection. Only the selected backend and driver are added
to the generated manifest. Memory uses the core default without extra dependencies.

Creating a project does not install dependencies, call a model or connect to a
database. Configure the selected backend environment variables in `.env` before
running the project; MongoDB must support transactions. Generated code creates
the driver connection and closes it after disposing the Controller.

Piped answers work for scripts too. EOF cancels rather than creating a default
project. For example, choose Agent only and confirm:

```sh
printf 'n\ny\n' | beavory new my-agent
```

Run generators from your project root:

```sh
beavory generate agent researcher
beavory g tool search
beavory g controller main
beavory g session chat
beavory g plugin logging
beavory g plugin guard --type hook --event tool.before
beavory g plugin context --type hook --event context.prepare
beavory g graph review-flow
```

| Kind | Destination |
| --- | --- |
| agent | `src/agents/<name>.ts` |
| tool | `src/tools/<name>.ts` |
| controller | `src/controllers/<name>.ts` |
| session | `src/sessions/<name>.ts` |
| plugin | `src/plugins/<name>.ts` |
| graph | `src/graphs/<name>.ts` |

Names use lowercase kebab-case. Existing files are never overwritten. Generators
create files; import and connect the resulting exports yourself. Existing projects
need `@beavory/core`; tool templates also need `zod`.

Plugin `--type` supports `basic` (default), `tool`, `hook`, `provider`, `storage`
and `capability`. These are templates for the same SDK Plugin contract. Tool,
provider, storage and capability templates accept values through constructors and
register them in setup. Resources created by your plugin should use `beavory.defer()`
for cleanup. Connections passed in remain your responsibility.

Hook templates require `--event` with a built-in event identifier. Transformation
hooks initially return their payload; other hooks initially do nothing. Implement
your behavior in the generated handler. Unsupported events are rejected.

Controller factories accept `{ agent, plugins? }`; call `initialize()` before use
and `dispose()` when finished. Agent factories accept a model selection.

Session factories accept an initialized Controller and optional `SessionOptions`:

```ts
import { createChatSession } from "./sessions/chat.js";

const session = await createChatSession(controller, {
  scope: { userId: "user-42" },
});
await session.thread.create({ title: "Conversation" });
// Subscribe and submit follow-ups through the Session API.
// When finished: await session.close();
```

The factory uses `controller.createSession(options)`. Without an explicit `id`,
each call gets a fresh ID. Pass `threadId` to create a thread immediately, or
create/select one through the returned Session before submitting follow-ups.

Use `beavory --help` or `beavory --version`. This package provides scaffolding;
runtime hosting, watch mode and an interactive chat interface are outside its scope.

## Maintaining templates

Editable source templates live in `templates/`: a project directory and separate
agent, tool, controller, session, plugin and graph templates. `.tpl` files contain ordinary output
text with `{{name}}`, `{{className}}`, `{{variableName}}`, `{{event}}` or dependency
version placeholders. Generated projects give every `@beavory/*` dependency a compatible `^` range, so the
selected backend's peer requirement can pick a newer Core patch. Missing
placeholder values fail before writing output.

`_gitignore.tpl` and `_env.example.tpl` become `.gitignore` and `.env.example`.
The starter reuses the agent generator for its assistant. Hook transformations
have a separate template so handler code stays in template files.

The published package includes `templates/` alongside `dist/`. Templates are
resolved relative to the installed module, independently of the working directory.
Tests compile generated files against the public SDK and exercise every generator
after installing a CLI tarball into an isolated prefix. Project composition lives
separately from the prompt flow in `ProjectWizard`, so new choices can be added
alongside their own templates as the SDK grows.

## Running a project

The CLI does not run or serve projects. Run `src/main.ts` with `npm start`. To
serve your runtime over HTTP/SSE, start it from your own code with
`await beavory.listen()` on your `Beavory` runtime, or mount it in your app
with an adapter. See the [server guide](../../examples/guide/docs/server/index.md).
A future `beavory dev` will open a playground for looking at agents and runs.

## Source organization

`src/bin.ts` is the executable entry; `src/cli.ts` parses arguments and dispatches
commands. `commands/` contains the new and generate handlers, and `runner.ts`,
which starts the child runner. `development/` owns that runner, `graph-runner.ts`,
and `project.ts`, which loads the project's default `Beavory` export.
`graph/command.ts` parses and runs the `beavory graph` subcommands. `scaffolding/` owns project options,
the wizard, template rendering and safe file creation. Help/version stay in the
dispatcher; no command registry or extra CLI framework is required.

## Graphs

`beavory graph` loads the default `Beavory` export of `src/index.ts`
and runs its registered graphs in-process. The project installs `@beavory/graph`;
the CLI uses the project's copy.

```sh
beavory graph list
beavory graph run <graphId> (--input <json> | --input-file <path>)
beavory graph resume <graphId> <runId> --answer <json> [--interrupt <id>]
beavory graph recover <graphId> <runId>
beavory graph runs <graphId> [--status <status>] [--limit <1-200>] [--cursor <cursor>]
beavory graph draw <graphId> [-o <file>]
```

`run`, `resume` and `recover` print step and node events live. `recover` continues a
run whose process crashed, once its lease expired. A suspended run prints its
`runId`, each interrupt's id and payload, and the `resume` command. `--answer`
applies to the single pending interrupt; `--interrupt <id>` names it explicitly and
is refused when several interrupts are pending.
A resume answers every pending interrupt, so with several, pass one JSON object
keyed by interrupt id. `draw` prints Mermaid, or
writes it to the `-o` file.

Agent nodes spend real tokens. `resume`, `recover` and `runs` run in a new process, so they
need a persistent graph store; runs in `MemoryGraphStore` end with the process.
A failed or cancelled run, or an error, exits with status 1. The command exits when it is done,
even if the project keeps database connections open.
