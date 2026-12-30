---
title: Introduction
description: What Beavory is, the building blocks (Agent, tools, Controller, Session, Thread, storage, plugins, graphs, server and client) and how they fit together, and a path through the guide.
---

# Introduction

Beavory is a TypeScript SDK for building agents: programs in which a model decides which of your functions to call, reads their results and keeps going until it can answer. You can run an agent from a script or a command-line tool, inside your own Node.js application, or behind an HTTP server that a browser calls.

The core package, `@beavory/core`, is small on purpose. It runs the agent loop, keeps messages and checkpoints, and calls hooks at each step of a run. Model providers, databases, tracing, workspace tools and the HTTP server are separate packages or plugins that you add when you need them. Each of these capabilities has a public interface, so when the built-in implementations do not fit, you can write your own.

Beavory is an early 0.x SDK, so APIs can change between releases.

## Quickstart

This agent answers questions about orders by calling a tool you wrote:

```ts
// agent.ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const getOrder = createTool({
  name: "get_order",
  description: "Look up an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: ({ orderId }) => ({ orderId, status: "shipped", eta: "Friday" }),
});

const support = new Agent({
  id: "support",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "You answer questions about orders. Use get_order to check an order.",
  tools: { get_order: getOrder },
});

const result = await support.generate("Where is order 42?");
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
console.log(result.text); // "Order 42 has shipped and should arrive on Friday."
```

[Installation](installation.md) sets up a folder that runs this file with `node --env-file=.env agent.ts`, and the [quick start](quick-start.md) builds a similar agent step by step.

Here is what happens when `generate()` runs:

1. Beavory sends the instructions, the question and a description of each tool to the model. The model sees the tool under its key in `tools`, here `get_order`, with its `description` and a JSON Schema built from `inputSchema`.
2. The model answers with a tool call: `get_order` with `{ "orderId": "42" }`. Beavory checks the arguments against `inputSchema`, runs `execute` and sends its return value back to the model as a tool message.
3. The model now has what it needs and answers in text. Because it asked for no more tools, the run ends with status `"completed"`.

Each model request, together with the tools it asked for, is a **turn**. The whole run, from the question to the final answer, is an **execution**. `result.messages` holds every message the execution produced, in order:

```ts
// result.messages →
// [
//   { role: "assistant", content: [{ type: "tool-call", toolCallId: "...", toolName: "get_order", arguments: { orderId: "42" } }] },
//   { role: "tool", content: [{ type: "data", data: { orderId: "42", status: "shipped", eta: "Friday" } }] },
//   { role: "assistant", content: [{ type: "text", text: "Order 42 has shipped and should arrive on Friday." }] },
// ]
```

`result.text` is the text of the last assistant message, and `result.tools` lists the tool runs with their arguments and results. The input question is not part of `messages`.

## When to use Beavory

Use Beavory when a model has to act, not only reply: call your functions, remember a conversation, wait for a person, or run as part of a larger workflow.

| You need | Use |
| --- | --- |
| One model request with no tools and no history | Your provider's SDK directly. Beavory adds little here. |
| A model that calls your functions until the task is done | A Beavory [Agent](agents/index.md) with [tools](agents/tools.md) |
| Conversations that continue, survive a restart or pause for an approval | The same Agent inside a [Controller](controller.md), with [Sessions](sessions/index.md) and [storage](../integrations/storage.md) |
| Steps in an order you fix in code, such as research, then summarize, then approve | A [Graph](graph/index.md) whose nodes call Agents |
| Agents that a browser, a mobile app or another service calls | The [server](server/index.md) and the [client](client/index.md) |

Beavory does not decide how your agents work together. It runs one Agent per execution; if one agent should hand work to another, write that in your own code, for example a tool whose `execute` calls a second Agent.

## The building blocks

Each block below adds one responsibility. You can stop at any level:

```text
Agent         a model, instructions and tools; runs executions
Controller    owns one Agent; adds plugins and a storage backend; creates Sessions
  Session     one conversation: queues your messages and streams the answers
    Thread    the conversation's history: messages, checkpoints, execution records
Graph         a workflow whose nodes call Agents or plain code
Beavory        a runtime that serves Agents, Controllers and Graphs over HTTP
```

### Agent

An `Agent` holds a model, instructions and tools, and runs executions with `generate()` or `stream()`. `generate()` waits for the end and returns the outcome; `stream()` yields an event for every step, so you can show text as the model writes it.

- **An Agent runs on its own.** It needs no server, database or setup call. Without a Controller, it keeps execution state in process memory, so nothing survives a restart.
- **Every call starts fresh.** The model sees only the input of this call. To continue a conversation, pass the earlier messages yourself or use a Session.
- **Its `id` must be unique in the process.** A second Agent with the same `id` throws `RegistrationConflict`. The ID also names the Agent in storage and on the server.
- **Limits stop runaway runs.** By default an execution stops after 32 turns, 128 tool calls or 64 model attempts, and ends with status `"stopped"`. See [Limits](agents/index.md#limits).

The model is any object that implements `ModelAdapter`. `@beavory/openai` provides `OpenAIChat` for the OpenAI Responses and Chat Completions APIs and for compatible endpoints; for another API, implement the interface yourself (see [Model providers](../reference/model-provider.md)).

### Tools

A tool is a function the model can ask to call. `createTool()` from `@beavory/core/tool` takes a `name`, a `description` the model reads to decide when to call it, a zod `inputSchema` and an `execute` function. Optional fields add an `outputSchema`, and a `responseSchema` with `resume` for tools that wait for a person.

When the model's arguments do not match `inputSchema`, `execute` does not run. The model gets the validation error as the tool result and can try again. When `execute` throws, the model gets `Tool failed: <message>` and the run continues, so a failing tool does not fail the execution. [Tools](agents/tools.md) covers results, errors and approvals.

### Controller, Session and Thread

A conversation that remembers what was said needs somewhere to keep it. A `Controller` is that runtime: it owns one Agent, starts your plugins and chooses the storage backend. A `Session`, created by the Controller, is one conversation, such as a chat tab or a support ticket. Its history lives in a `Thread`.

```ts
import { Agent, Controller, stream, text } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
});
const controller = new Controller({ id: "my-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({ threadId: "chat-1" });
  const answered = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.end) resolve();
    });
  });
  await session.followUp("Hi, my name is Alex.");
  await answered;
} finally {
  await controller.dispose();
}
```

- `initialize()` starts plugins and opens storage. Every other Controller method throws `ControllerNotReady` until it resolves. `dispose()` closes the Sessions, shuts down the Agent and disposes the plugins.
- `followUp()` resolves when your message is queued, not when the model answers. The answer arrives as events on `session.subscribe()`. Messages sent while the model is still answering wait in the Session's queue.
- `threadId` creates a Thread with that ID and selects it. Every message to this Session continues that history, so the next question can refer to Alex by name.
- A Thread also keeps **checkpoints**, written at the points where an execution must be able to continue. That is what lets a run pause for a person and resume later, even in another process. See [Checkpoints](storage.md#checkpoints).

Once an Agent belongs to a Controller, its direct `generate()` and `stream()` calls also use the Controller's plugins and storage, so initialize the Controller before you call the Agent.

### Storage

Without a storage plugin, a Controller keeps everything in memory and loses it when the process exits. A storage plugin moves it to a database: Threads, messages, checkpoints, Sessions, and execution records (streams, turns, model attempts and tool executions) that you can query later.

```ts
import { LibsqlStoragePlugin } from "@beavory/libsql";
import Database from "libsql";

const database = new Database("./state.db");
const storage = new LibsqlStoragePlugin({ database });
// new Controller({ id: "my-app", agent, plugins: [storage] })
// After controller.dispose(): database.close()
```

Beavory ships backends for libSQL (SQLite), PostgreSQL and MongoDB. You create the database connection and pass it in; Beavory never opens or closes it for you. Register one storage backend per Controller. The same packages also provide a vector store for [RAG](rag/index.md) and a run store for graphs. See [Storage](../integrations/storage.md).

### Plugins and hooks

A plugin adds behavior to every execution of a Controller without changing the Agent. It is an object with an `id` and a `setup(beavory)` method, in which it registers tools, hooks, storage or model providers:

```ts
import { tool, type Plugin, type PluginContext } from "@beavory/core";

export class ToolLogPlugin implements Plugin {
  readonly id = "tool-log";

  setup(beavory: PluginContext): void {
    beavory.hook(tool.start, event => {
      console.log(`calling ${event.payload.toolName}`, event.payload.arguments);
    });
  }
}
```

A hook is a function Beavory calls at a named point of a run. Depending on the point, it watches (`tool.start`), changes what passes through (`context.prepare` can add to the instructions of every model request) or decides what happens next (`tool.before` can skip a tool call or stop the run). The logger, the storage backends, OpenTelemetry tracing, workspace tools and Code Mode are all plugins. See [Plugins and hooks](../plugins/plugins-and-hooks/index.md).

### Graphs

An Agent decides its own steps. When you want to fix the order yourself, use `@beavory/graph`: a graph is a set of nodes that share one typed state, joined by edges that decide what runs next. A node can call an Agent, run plain code or pause until a person answers.

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

export const report = new Graph({ id: "report", state: { topic: last(z.string()), summary: last(z.string().optional()) } })
  .node("research", state => ({ summary: `Notes about ${state.topic}` }))
  .edge("research", END)
  .start("research");

const done = await report.run({ topic: "solid-state batteries" });
console.log(done.status); // "completed"
```

A graph needs no Controller or Session. Runs can be saved in a graph store after every step, so a paused run can be resumed later, from your code, over HTTP or with `beavory graph resume`. See [Graphs](graph/index.md).

### Evals

A new prompt can fix one answer and break ten others. `@beavory/evals` runs your real Agent on saved questions, gives its tools saved results so that nothing is sent or paid again, scores the answers and compares them with the time before. It can also score what the Agent answers to real users, and keep their feedback. See [Evals](evals/index.md).

### Server and client

`@beavory/server` serves what you register over HTTP, with JSON routes, server-sent events (SSE) for streaming and an OpenAPI document:

```ts
import { Beavory } from "@beavory/server";
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const support = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
});
const beavory = new Beavory({ agents: [support] });
const server = await beavory.listen(); // http://127.0.0.1:4117 by default
```

`new Beavory()` only registers. It does not open a port until you call `listen()`, and it never creates Controllers or Sessions: register a Controller with `controllers: [...]` to serve Sessions. Every route is open until you add [authentication](server/auth.md). You can also mount the same routes in an Express, Fastify or Hono app. On the other side, `@beavory/client` is a typed client for browsers and Node.js. See [Server](server/index.md) and [Client](client/index.md).

### RAG and TypeSafe

Two packages solve problems next to the agent loop:

- `@beavory/rag` reads documents (PDF, Word, HTML, Markdown, CSV and Excel files) and splits them into chunks. A vector store from a database package embeds and searches them, and you give the results to the model, usually through a tool. See [RAG](rag/index.md).
- `@beavory/typesafe` asks typed questions about your data and returns probabilities instead of free text, for decisions your code branches on: routing a ticket, checking a tool call against a policy. See [TypeSafe](typesafe/index.md).

## How an execution runs

Every execution goes through the same steps, and each step is an event. `stream()` yields these events, Sessions deliver them to `subscribe()`, and plugins can hook them. For the quickstart, the main events arrive in this order:

```text
stream.started  input.received
turn.start      model.start  tool.call.start  tool.call.end  model.end
                tool.start   tool.end                                   turn.end
turn.start      model.start  text.start  text.delta …  text.end  model.end   turn.end
stream.end
```

The first turn ends with a tool call, so Beavory runs the tool and starts a second turn with the result. The second turn ends with text and no tool call, so the execution ends. In a [Controller](controller.md), Beavory commits a checkpoint (`checkpoint.committed`) between the steps, which is why a stored execution can continue after a crash. An Agent on its own keeps the steps in memory and commits a checkpoint only when it pauses. [Streaming](agents/streaming.md) explains each event and how to render them; [Events and hooks](../reference/events-and-hooks.md) lists them all.

An execution ends with one of these statuses on `stream.end` and on the `generate()` result:

| Status | Meaning |
| --- | --- |
| `completed` | The model gave a final answer. |
| `stopped` | A limit or a hook ended the run early. `reason` says why, for example `MaxTurns`. |
| `suspended` | A tool or hook is waiting for an answer, such as a person's approval. Resume it with that answer. |
| `failed` | Something broke, such as the model request. `error` has the details. |
| `cancelled` | The run was aborted, for example through the `signal` option. |
| `interrupted` | A tool was running when the execution stopped, so its outcome is unknown. Recover it, or in a Session recover or abort it. |

`generate()` resolves with every one of these; it throws only when nothing ran or the outcome couldn't be recorded, so check `result.status`.

## Who owns what

Beavory never creates runtime objects behind your back. Knowing who creates and closes each one avoids most lifecycle bugs:

- **You create Agents, Controllers and Sessions.** Creating an Agent does not create a Controller, and registering `agents` on the server does not either.
- **A Controller owns exactly one Agent.** Use one Controller per Agent and keep it for the life of the process. Create a Session per conversation.
- **You own database connections.** Open them before the Controller, pass them to the storage plugin, and close them after `controller.dispose()`.
- **Plugins clean up what they create.** A plugin releases its own resources with `beavory.defer()` or a cleanup function returned from `setup()`. A connection you pass into a plugin stays yours.
- **The server exposes what you register.** It does not orchestrate agents, add access rules or create Sessions on its own. Deciding who may call what is your application's job.

## Choosing where to start

| | Agent alone | Controller and Session | Graph | Server |
| --- | --- | --- | --- | --- |
| Who decides the steps | The model | The model | Your code | Whatever you register |
| Remembers a conversation | No, pass history yourself | Yes, in a Thread | Through its state | Yes, for registered Controllers |
| Plugins | Only through a Controller | Yes | Through the Agents it calls | Through registered Controllers |
| Survives a restart | No | With a storage plugin | With a graph store | With the storage of what you registered |
| Setup | None | `initialize()` and `dispose()` | None | `listen()` or an adapter |

Most applications start with an Agent alone, add a Controller when they need a conversation or a plugin, and add the server when something outside the process must call them.

## Learning path

Read the guide in this order the first time:

1. [Installation](installation.md): set up Node.js, TypeScript, packages and credentials.
2. [Quick start](quick-start.md): build an agent with a tool, stream its answer and keep a conversation.
3. [Agents](agents/index.md) and [Tools](agents/tools.md): instructions, models, limits, results and errors, then [Suspend and resume](agents/suspend-and-resume.md).
4. [Streaming](agents/streaming.md): the events of a run and how to render them.
5. [Controller](controller.md) and [Sessions](sessions/index.md): conversations that continue, also after a [pause for a person](sessions/suspend-and-resume.md).
6. [Storage](storage.md): what is saved, and [how to continue after a crash](sessions/errors-and-retries.md#recover-after-a-crash).
7. [Storage](../integrations/storage.md): keep conversations in a database.
8. [Plugins and hooks](../plugins/plugins-and-hooks/index.md): change every run without changing the Agent.
9. [Graphs](graph/index.md), [RAG](rag/index.md) and [TypeSafe](typesafe/index.md): workflows, your documents and typed decisions.
10. [Server](server/index.md) and [Client](client/index.md): call your agents over HTTP.

The [CLI](cli.md) can generate a project and files that follow the same layout at any point.

## Where to go next

| Goal | Start here |
| --- | --- |
| Set up a project by hand | [Installation](installation.md) |
| Run your first agent with a tool | [Quick start](quick-start.md) |
| Generate a project and files | [CLI](cli.md) |
| Chat with your agents and look inside their runs | [Playground](playground.md) |
| Configure an Agent: instructions, limits, models | [Agents](agents/index.md) |
| Give the model functions to call | [Tools](agents/tools.md) |
| Show output as it arrives | [Streaming](agents/streaming.md) |
| Add plugins and storage to an Agent | [Controller](controller.md) |
| Hold a conversation that continues | [Sessions](sessions/index.md) |
| Pause for a person and resume later | [Suspend and resume](agents/suspend-and-resume.md), and [in a Session](sessions/suspend-and-resume.md) |
| Continue after a crash | [In a Session](sessions/errors-and-retries.md#recover-after-a-crash), or [a direct Agent call](agents/errors-and-retries.md#recover-after-a-crash) |
| Run a multi-step workflow | [Graphs](graph/index.md) |
| Search your documents | [RAG](rag/index.md) |
| Classify or route with typed answers | [TypeSafe](typesafe/index.md) |
| Serve agents over HTTP | [Server](server/index.md) |
| Call a server from a browser or Node.js | [Client](client/index.md) |
| Write a plugin or hook | [Plugins and hooks](../plugins/plugins-and-hooks/index.md) |
| Let an agent read, edit and run commands in a project | [Workspace tools](../plugins/workspace-tools/index.md) |
| Let the model call many tools from one script | [Code Mode](../plugins/code-mode/index.md) |
| Run commands in a process or container sandbox | [Sandbox](../plugins/sandbox.md) |
| Log events | [Logger](../plugins/logger.md) |
| Use OpenAI models | [OpenAI](../integrations/openai.md) |
| Keep conversations in a database | [Storage](../integrations/storage.md) |
| Trace runs | [OpenTelemetry](../integrations/opentelemetry.md) |
| Look up a class, option or event | [Reference: Agent](../reference/agent.md), [Events and hooks](../reference/events-and-hooks.md) |
| See every package | [Reference: Packages](../reference/packages.md) |
