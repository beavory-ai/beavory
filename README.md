<div align="center">

<img src="docs\assets\beavory.png" alt="Beavory" width="150" />

<h1>Beavory</h1>

<h3>Anything can be a plugin.</h3>

<p>
A TypeScript framework and SDK for building CLI agents and embedding agents in applications.
</p>

<p>
  <a href="#install"><b>Install</b></a> ·
  <a href="#your-first-agent"><b>Quick start</b></a> ·
  <a href="examples/guide/README.md"><b>Guides</b></a> ·
  <a href="#packages"><b>Packages</b></a>
</p>

</div>

Start with an Agent, a model and your own tools. Add a Controller when you need plugins, and Sessions when you need conversations. Core provides the agent loop, messages, hooks, state and checkpoints; you choose how to extend them.

## Install

Requires Node.js **24.22.1 or newer**. Examples use TypeScript and ES modules.

```sh
npm install @beavory/core @beavory/openai zod
```

## Your first agent

Create `.env` with your credentials and a model available to your account:

```dotenv
OPENAI_API_KEY = <your-api-key>
OPENAI_MODEL = <your-model-id>
```

Save this as `agent.ts` in a project with `"type": "module"` in `package.json`:

```ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "Be concise and helpful.",
});

const result = await agent.generate("What can an agent do with tools?");
console.log(result.text);
```

```sh
node --env-file=.env agent.ts
```

Agent runs directly, without Controller initialization. `generate()` resolves with
the outcome when execution ends or suspends, including a failed run, so check
`result.status`; it can include multiple model requests and tool calls. Use `stream()` to consume events as they arrive:

```ts
import { text, stream } from "@beavory/core";

for await (const event of agent.stream("Explain agent tools briefly.")) {
  if (event.type === text.delta) {
    process.stdout.write(event.payload.delta);
  }
  if (event.type === stream.error) throw Error(event.payload.error.message);
  if (event.type === stream.end && event.payload.error) {
    throw Error(event.payload.error.message);
  }
}
```

Separate direct calls have independent context. Use a Session for a continuing
conversation, or pass the messages you want each call to receive.

## Add your own tools

```ts
import { createTool } from "@beavory/core/tool";
import { z } from "zod";

const add = createTool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});

const calculator = new Agent({
  id: "calculator",
  model: agent.getModel(),
  tools: { add },
});

await calculator.generate("Use add to calculate 27 + 15.");
```

Return text, JSON or a `ToolMessage`. Beavory binds the result to the model's tool
call automatically. Tools can also be registered by plugins.

## Build up as you need

| API          | Use it for                                                             |
| ------------ | ---------------------------------------------------------------------- |
| `Agent`      | Model configuration, instructions, tools, `generate()` and `stream()`  |
| `Controller` | Plugin registration, shared services and storage lifecycle             |
| `Session`    | Queued follow-ups, subscriptions, model selection and thread selection |
| `Thread`     | Conversation history, checkpoints, forks and execution records         |

Plugins can register tools, model providers, storage backends and custom
capabilities, and participate through typed hooks. Skills, long-term memory,
commands, compaction and delegation strategies can be implemented with these
extension APIs to suit your application.

## Guides

Start with the [developer guide](examples/guide/README.md). Examples use the
public SDK and credentials you supply.

| Guide                                                | What it covers                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| [Agent](examples/guide/docs/agents/index.md)                     | Generate, messages, instructions and model overrides               |
| [Streaming](examples/guide/docs/agents/streaming.md)                | Text/reasoning deltas, tools and token usage                       |
| [Tools and messages](examples/guide/docs/agents/tools.md)        | Zod schemas, tool context and `ToolMessage`                        |
| [Controller and Session](examples/guide/docs/sessions/index.md) | Conversations, queues, subscriptions and threads                   |
| [Plugins](examples/guide/plugins/plugins-and-hooks/index.md)                 | Custom plugins, hooks, logging and loading plugins after packaging |
| [OpenTelemetry](examples/guide/integrations/opentelemetry.md)    | Trace model calls, tools, retries and resumed executions           |
| [Storage](examples/guide/integrations/storage.md)                 | SQLite, PostgreSQL, MongoDB and restoring conversations            |
| [Server](examples/guide/docs/server/index.md)                   | Standalone HTTP APIs, independent Sessions and shared Thread SSE    |
| [Graphs](examples/guide/docs/graph/index.md)                    | Workflows with typed state, parallel steps, suspend/resume and stored runs |

## Packages

Install the packages your application uses:

| Package                                               | Provides                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------ |
| [`@beavory/core`](packages/core/README.md)             | Agent execution, sessions, messages, tools, hooks, state and in-memory storage |
| [`@beavory/cli`](packages/cli/README.md)              | Project and file scaffolding with `beavory new` and `beavory generate`, and running graphs with `beavory graph` |
| [`@beavory/openai`](packages/openai/README.md)         | OpenAI Responses, Chat Completions and embedding adapters                       |
| [`@beavory/typesafe`](packages/typesafe/README.md)     | Typed TypeSafe calls for classification, routing and application decisions, with optional persistence |
| [`@beavory/core/plugin`](examples/guide/plugins/authoring.md) | Optional Node entry for plugin discovery, loading and npm management |
| [`@beavory/logger`](plugins/logger/README.md) | Standalone structured logging plugin with console and file transports |
| [`@beavory/workspace`](plugins/workspace/README.md)   | Local workspace tools for reading, editing, applying patches and running shell commands |
| [`@beavory/sandbox`](packages/sandbox/README.md)       | The `Sandbox` interface, `LocalSandbox`, `DockerSandbox`, also as one sandbox per user, and a conformance suite |
| [`@beavory/code-mode`](plugins/code-mode/README.md)   | A `codemode` tool: the model writes JavaScript that calls your tools, optionally in a sandbox |
| [`@beavory/rag`](packages/rag/README.md)               | Independent document reading and structure-aware chunking                      |
| [`@beavory/graph`](packages/graph/README.md)           | Graph workflows: typed state, parallel steps, node suspend/resume and stored runs |
| [`@beavory/evals`](packages/evals/README.md)           | Evaluations: datasets, experiments that run the real agent with saved tool results, scoring and comparing; scores of real runs and feedback |
| [`@beavory/opentelemetry`](packages/opentelemetry/README.md)     | OTLP tracing with Langfuse and Laminar adapters                 |
| [`@beavory/libsql`](plugins/database/libsql/README.md)         | State/checkpoint storage using a borrowed libSQL database; optional `/vector` entry for vector/BM25 search, `/graph` for graph runs and `/evals` for evaluations |
| [`@beavory/server`](packages/server/README.md)         | Runtime registration, standalone HTTP/SSE, Express/Hono/Fastify adapters and graph routes |
| [`@beavory/postgresql`](plugins/database/postgresql/README.md) | PostgreSQL persistence; optional `/vector`, `/graph` and `/evals` entries                 |
| [`@beavory/mongodb`](plugins/database/mongodb/README.md)       | MongoDB persistence; optional `/vector`, `/graph` and `/evals` entries                    |

Beavory is an early **0.x** SDK; APIs can change between releases. To work on Beavory
itself, see [Contributing](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE).
