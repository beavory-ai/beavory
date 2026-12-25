---
title: Create a project
description: "Start a project that runs as soon as it is installed."
---

# Create a project

`beavory new` writes a small project with an agent, its settings and a database if you want one.

## Use `beavory new`

`beavory new <name>` creates the folder `<name>` in the current directory. The name must be lowercase kebab-case (`my-agent`, `support-bot-2`), at most 100 characters, and the folder must not exist yet. Otherwise the CLI stops before asking anything:

```text
beavory: Target already exists: my-agent
beavory: Use a lowercase kebab-case name, at most 100 characters (no paths or reserved device names).
```

### Answer the questions

The questions decide how much of Beavory the starter uses:

- **Use Controller?** No gives you an Agent alone, which answers one prompt per run. Yes wraps it in a [Controller](../controller/index.md), which adds plugins and storage.
- **Use Session?** Asked only with a Controller. Yes talks to the Agent through a [Session](../sessions/index.md) and streams the answer; No calls `generate()` on the Agent and prints the result.
- **Storage backend?** Asked only with a Controller. Memory keeps state in the process. libSQL, PostgreSQL and MongoDB store it in a database; see [Storage backends](#storage-backends).

Answer `y`, `yes`, `n` or `no`; an empty answer means No. Choose the backend by number; an empty answer means 1, Memory. Any other answer prints a hint and asks again. Before writing, the CLI prints a summary such as `my-agent: Agent + Controller + memory` and asks `Create project?`.

To stop, type `cancel`, press Ctrl+C or answer No to `Create project?`. The CLI prints `Project creation cancelled.` and writes nothing. If writing fails halfway, it removes the folder, so you can run the command again.

The questions read standard input, so a script can pipe the answers. The end of input cancels instead of choosing defaults, so give every answer, including the confirmation:

```sh
printf 'n\ny\n' | npx @beavory/cli new my-agent   # Agent only, then confirm
printf 'y\ny\n2\ny\n' | npx @beavory/cli new my-agent   # Controller, Session, libSQL
```

### What it creates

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

Each `npm start` creates a new Session and Thread. With a database, earlier conversations stay stored, but the starter does not reopen them. To continue one, restore its Session by ID; see [Storage](../../integrations/storage.md).
