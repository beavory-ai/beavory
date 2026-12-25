---
title: Installation
description: Set up a Node.js project for Beavory by hand, choose packages, configure TypeScript and ES modules, load credentials from an env file, and pick a model provider and storage.
---

# Installation

This page sets up a Node.js project that runs Beavory agents, and explains each choice on the way: which packages you need, how TypeScript and ES modules are configured, where credentials go, and which model provider and storage to start with. If you would rather have a project generated for you, use the [CLI](cli/index.md); it makes the same choices, and this page explains them.

## Quickstart

You need Node.js 24.22.1 or newer and an API key from a model provider. The examples use OpenAI.

```sh
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module
npm install @beavory/core @beavory/openai zod
```

Create `.env` next to `package.json`:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=your-model-id
```

Save this as `hello.ts`:

```ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const apiKey = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL;
if (!apiKey || !model) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL in .env.");

const agent = new Agent({ id: "assistant", model: new OpenAIChat({ apiKey, model }) });
const result = await agent.generate("Say hello in five words.");
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
for (const message of result.messages) {
  for (const part of message.content) {
    if (part.type === "text") console.log(part.text);
  }
}
```

Run it:

```sh
node --env-file=.env hello.ts
```

It prints the model's greeting, such as `Hello! Nice to meet you.` If it does, Node can run TypeScript, the packages resolve, and your credentials reach the provider. A failed model request, for example with a wrong key, does not throw from `generate()`: it returns `status: "failed"` with the provider's `error`, so the script throws that error itself. Every example that runs an agent makes real model requests, which can cost money.

What each step did:

- `npm pkg set type=module` makes Node treat your `.js` and `.ts` files as ES modules. Beavory packages are ES modules only, and top-level `await`, as in `hello.ts`, works only in a module.
- `@beavory/core` is the SDK, `@beavory/openai` connects it to OpenAI models, and `zod` describes the arguments of your tools.
- `--env-file=.env` loads the file into `process.env` before your code runs.
- Node runs `hello.ts` directly by removing its type annotations. It does not check types; see [Set up TypeScript](#set-up-typescript).

## When to set up by hand

| You want | Use |
| --- | --- |
| To learn what every file and package does, or to try one file quickly | This page |
| To add Beavory to an application you already have | This page: install the packages and follow [Set up TypeScript](#set-up-typescript) |
| A ready project with an Agent, and optionally a Controller, Session and storage | [`beavory new`](cli/index.md) |

Both paths end with the same public API, so you can switch later without changing your agent code.

## Requirements

- **Node.js 24.22.1 or newer.** Every Beavory package declares this in `engines`. Node 24 also runs `.ts` files directly and loads env files with `--env-file`, which the guide relies on.
- **ES modules.** Beavory's packages export only `import` entry points. `require("@beavory/core")` from a CommonJS file fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. Set `"type": "module"` in `package.json`, or use `.mts` files.
- **Any package manager.** The guide uses npm; pnpm, Yarn and Bun work the same way.
- **A model provider account.** Beavory ships an OpenAI adapter, which also works with endpoints that speak the OpenAI API. See [Choose a model provider](#choose-a-model-provider).

## Choose packages

Install only what your application uses. Each package has its own version and its own release.

`@beavory/core` and `zod` are the base. Core lists zod as a peer dependency, so it uses the copy in your project; install it yourself, because your tool schemas import it too.

| Package | Install it when you want | Extra packages it needs |
| --- | --- | --- |
| `@beavory/core` | Agents, tools, Controllers, Sessions, Threads, hooks and in-memory storage. Always. | `zod` |
| `@beavory/openai` | OpenAI models, or an endpoint compatible with the OpenAI API, and OpenAI embeddings | |
| `@beavory/libsql` | To store state in a local SQLite file or in libSQL | `libsql@0.5.29` (exactly this version) |
| `@beavory/postgresql` | To store state in PostgreSQL | `pg`, and `@types/pg` for TypeScript |
| `@beavory/mongodb` | To store state in MongoDB (a replica set or sharded cluster) | `mongodb` 6, version 6.21 or newer |
| `@beavory/server` | To serve Agents, Controllers and Graphs over HTTP and SSE | `express` or `hono` only for those adapters |
| `@beavory/client` | To call a Beavory server from a browser or Node.js. It has no dependencies and does not need core. | |
| `@beavory/graph` | Workflows with typed state, branches, parallel nodes and pauses | |
| `@beavory/rag` | To read documents and split them into chunks for search | A database package's `/vector` entry to store them |
| `@beavory/typesafe` | Typed classification and routing decisions | A TypeSafe API key |
| `@beavory/logger` | Structured logs of every event, to the console or files | |
| `@beavory/opentelemetry` | Traces sent to Langfuse, Laminar or any OTLP collector | |
| `@beavory/workspace` | Tools that read, edit and search files and run commands | `@beavory/sandbox` to run commands in a sandbox |
| `@beavory/code-mode` | One tool that lets the model call many tools from a script | `@beavory/sandbox` to run scripts in a sandbox |
| `@beavory/sandbox` | Run commands in a separate process or a Docker container | Docker for `DockerSandbox` |
| `@beavory/cli` | To generate projects and files, and run graphs | Nothing in your project: run it with `npx` |
| `@beavory/auth-*` | To check requests to the server: API keys, JWTs, Clerk, Google or better-auth | |

Plugins, providers and backends list `@beavory/core` as a peer dependency, so they all use the one copy in your project. Keep it that way: with two copies of core in one application, objects from one copy are not recognized by the other. If your package manager reports a peer dependency conflict, update the `@beavory/*` packages together. [Reference: Packages](../reference/packages.md) lists the entry points of each package, such as `@beavory/core/tool` and `@beavory/libsql/vector`.

## Set up TypeScript

There are two ways to run your TypeScript: let Node run the `.ts` files directly, or compile them to JavaScript with `tsc` first. Both work with Beavory; they differ in what you can write and in how relative imports look.

| | Run `.ts` directly | Compile with `tsc` |
| --- | --- | --- |
| Run | `node --env-file=.env src/main.ts` | `tsc` then `node --env-file=.env dist/main.js` |
| Relative imports | `./tools.ts` | `./tools.js` |
| TypeScript syntax | Only syntax that can be erased: no `enum`, `namespace` or constructor parameter properties | All of it |
| Type checking | Separate: `tsc --noEmit` | Part of the build |
| Good for | Scripts, trying things, this guide's single-file examples | Applications, projects made by `beavory new` |

### Run `.ts` files directly

Node 24 strips type annotations and runs the result. It does not read `tsconfig.json` and does not check types, so add TypeScript to catch mistakes before you run:

```sh
npm install -D typescript @types/node
```

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true
  }
}
```

Check types with `npx tsc --noEmit`. Three options matter for direct runs:

- `allowImportingTsExtensions` lets you write `import { add } from "./tools.ts"`. Node needs the real file name; an import of `./tools.js` fails with `ERR_MODULE_NOT_FOUND`, because there is no such file.
- `erasableSyntaxOnly` reports syntax that Node cannot strip, such as `enum`, before you run the file.
- `verbatimModuleSyntax` makes you write type-only imports as `import type { Plugin } from "@beavory/core"` or `import { type Plugin }`. Node removes types without knowing which imports are types, so an import of a type without `type` fails at run time.

### Compile with `tsc`

Projects made by `beavory new` compile to `dist/` and run the JavaScript. This is the `tsconfig.json` they use:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src/**/*.ts"]
}
```

And these scripts in `package.json`:

```json
{
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "start": "npm run build && node --env-file=.env dist/main.js",
    "typecheck": "tsc --noEmit -p tsconfig.json"
  }
}
```

With `module: "NodeNext"`, relative imports name the compiled file: `import { add } from "./tools.js"` in `src/main.ts` refers to `src/tools.ts`. The multi-file examples in this guide use this style.

## Add credentials

Keep API keys and connection strings in an env file, never in code:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=your-model-id
```

- **Keep it out of version control.** Add `.env` to `.gitignore`. Commit a `.env.example` with the same names and empty values instead, so others know what to set. Projects made by `beavory new` do both.
- **Load it when Node starts.** `node --env-file=.env main.ts` loads the file before your code runs. If the file does not exist, Node exits with `.env: not found`. Use `--env-file-if-exists=.env` when the variables may come from the environment instead, as in a container. In code, `process.loadEnvFile(".env")` does the same.
- **Check the values.** `process.env.OPENAI_MODEL!` only silences TypeScript. If the variable is missing, `new OpenAIChat()` throws `model id must be a nonempty string`, which does not name the variable. Check required variables at startup, as `hello.ts` does, so a missing one fails with a message that says what to set.
- **Choose the model in the environment.** `OPENAI_MODEL` is any model ID your account can call. Keeping it out of code lets you change it per environment.

## Choose a model provider

An Agent's `model` is any object that implements `ModelAdapter`. `@beavory/openai` provides `OpenAIChat`, which accepts the OpenAI SDK's client options, such as `baseURL`, `timeout`, `maxRetries` and `defaultHeaders`:

```ts
import { OpenAIChat } from "@beavory/openai";

// The OpenAI Responses API, the default.
const openai = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});

// Any endpoint that speaks the Chat Completions API.
const compatible = new OpenAIChat({
  api: "chat-completions",
  apiKey: process.env.PROVIDER_API_KEY!,
  baseURL: process.env.PROVIDER_BASE_URL!,
  model: process.env.PROVIDER_MODEL!,
  connectionId: "provider-main",
});
```

- `api` defaults to `"responses"`. Many other providers and local model servers implement only Chat Completions; select `"chat-completions"` for them.
- Native request options sit next to the connection options, and their names follow the selected API, such as `max_output_tokens` for Responses and `max_completion_tokens` for Chat Completions. Beavory sends only the options you set.
- `connectionId` names the connection in stored state. When conversations are kept in a database, use a stable, non-secret ID so a Session restored after a restart can use the same model connection.

For another API, implement `ModelAdapter` yourself: one object that streams the model's answer as chunks. See [Model providers](../reference/model-provider.md) and the [OpenAI integration](../integrations/openai.md).

## Choose storage

Storage matters only once you use a [Controller](controller/index.md). An Agent alone keeps its state in memory, and so does a Controller without a storage plugin. Start there; add a database when conversations must survive a restart or be inspected later.

| Backend | Install | You pass | Use it when |
| --- | --- | --- | --- |
| Memory | Nothing | Nothing | Development, tests and short-lived processes. Everything is lost on exit. |
| libSQL | `@beavory/libsql libsql@0.5.29` | A `libsql` `Database` | One process with a local file, or a libSQL server |
| PostgreSQL | `@beavory/postgresql pg` | A `pg` `Pool` | Several processes or servers sharing state |
| MongoDB | `@beavory/mongodb mongodb` | A MongoDB `Db` | You already run MongoDB as a replica set or sharded cluster, which transactions need |

Each backend creates its tables or collections the first time it opens. You create the connection and close it after the Controller is disposed; Beavory never closes it for you. The same packages store RAG vectors (from their `/vector` entry) and graph runs (from `/graph`). [Storage](../integrations/storage.md) shows a full example.

## Next

| Goal | Start here |
| --- | --- |
| Write an agent with a tool, stream it and keep a conversation | [Quick start](quick-start.md) |
| Generate a project instead | [CLI](cli/index.md) |
| Learn how the building blocks fit | [Introduction](index.md) |
| Keep conversations in a database | [Storage](../integrations/storage.md) |
| See every package and entry point | [Reference: Packages](../reference/packages.md) |
