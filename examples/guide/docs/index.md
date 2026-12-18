---
title: Introduction
description: What Tessar is, a first agent in a few lines, and where to go next for each thing you want to build.
---

# Introduction

Tessar is a TypeScript SDK for building agents: command-line agents, and agents that run inside your own application. The core is small. It runs the agent loop (call the model, run the tools it asks for, feed the results back) and handles messages, hooks, state and checkpoints. Everything else, such as storage, tracing and workspace tools, is a separate package or plugin that you add when you need it.

Tessar is an early 0.x SDK, so APIs can change between releases.

## A first agent

```ts
import { Agent } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "Answer in one sentence.",
});

const result = await agent.generate("What does an agent loop do?");
console.log(result.status); // "completed"
```

The [quick start](quick-start.md) turns this into a runnable project with a tool.

## How the pieces fit

Start with the smallest piece and add the next one only when you need it:

- An **Agent** holds a model, instructions and tools, and runs on its own. It is enough for a script or a single request.
- A **Controller** wraps one Agent and adds plugins and storage.
- A **Session**, created by a Controller, is a conversation that continues: it keeps history in a **Thread** and queues follow-up messages.
- A **Graph** wires Agents and plain TypeScript steps into a workflow with typed state.

[Agents](agents.md#choose-agent-controller-and-session-or-graph) explains when to move from one to the next.

## Where to go next

| Goal | Start here |
| --- | --- |
| Set up a project by hand | [Installation](installation.md) |
| Run your first agent with a tool | [Quick start](quick-start.md) |
| Generate a project and files | [CLI](cli.md) |
| Configure an Agent: instructions, limits, models | [Agents](agents.md) |
| Give the model functions to call | [Tools](tools.md) |
| Show output as it arrives | [Streaming](streaming.md) |
| Add plugins and storage to an Agent | [Controller](controller.md) |
| Hold a conversation that continues | [Sessions and threads](sessions-and-threads.md) |
| Pause for a person and resume later | [State and checkpoints](state-and-checkpoints.md) |
| Run a multi-step workflow | [Graphs](graph.md) |
| Search your documents | [RAG](rag.md) |
| Classify or route with typed answers | [TypeSafe](typesafe.md) |
| Serve agents over HTTP | [Server](server/index.md) |
| Call a server from a browser or Node.js | [Client](client.md) |
| Write a plugin or hook | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Let an agent read, edit and run commands in a project | [Workspace tools](../plugins/workspace-tools.md) |
| Let the model call many tools from one script | [Code Mode](../plugins/code-mode.md) |
| Run commands in a process or container sandbox | [Sandbox](../plugins/sandbox.md) |
| Log events | [Logger](../plugins/logger.md) |
| Use OpenAI models | [OpenAI](../integrations/openai.md) |
| Keep conversations in a database | [Storage](../integrations/storage.md) |
| Trace runs | [OpenTelemetry](../integrations/opentelemetry.md) |
| Look up a class, option or event | [Reference: Agent](../reference/agent.md), [Events and hooks](../reference/events-and-hooks.md) |
| See every package | [Reference: Packages](../reference/packages.md) |
