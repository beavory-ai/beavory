# Beavory developer guide

Guides for building CLI agents and embedding agents in applications. They are also published on the Beavory website, in four sections: Docs, Plugins, Integrations and Reference.

## Docs

Getting started

- [Introduction](docs/index.md)
- [Installation](docs/installation.md)
- [Quick start](docs/quick-start.md)
- [CLI](docs/cli.md)
- [Playground](docs/playground.md)

Build

- **Agents**: [Agents overview](docs/agents/index.md), [Streaming](docs/agents/streaming.md), [Structured output](docs/agents/structured-output.md), [Tools](docs/agents/tools.md), [Suspend and resume](docs/agents/suspend-and-resume.md), [Signals and cancel](docs/agents/signals.md), [Errors and recovery](docs/agents/errors-and-retries.md)
- [Controller](docs/controller.md)
- **Sessions**: [Sessions overview](docs/sessions/index.md), [Messages and history](docs/sessions/messages.md), [Streaming](docs/sessions/streaming.md), [Structured output](docs/sessions/structured-output.md), [Signals](docs/sessions/signals.md), [Threads and forks](docs/sessions/threads.md), [Suspend and resume](docs/sessions/suspend-and-resume.md), [Errors and recovery](docs/sessions/errors-and-retries.md)
- [Storage](docs/storage.md)
- **Evals**: [Evals overview](docs/evals/index.md), [Datasets and cases](docs/evals/datasets.md), [Scoring](docs/evals/scoring.md), [Compare and CI](docs/evals/compare.md), [Server and client](docs/evals/server-and-client.md)

Workflows

- **Graphs**: [Graphs overview](docs/graph/index.md), [Nodes and routes](docs/graph/state-and-nodes.md), [Streaming](docs/graph/streaming.md), [Suspend and resume](docs/graph/suspend-and-resume.md), [Errors and retries](docs/graph/errors.md), [Store runs](docs/graph/storage.md), [Server and CLI](docs/graph/server-and-cli.md), [Test a graph](docs/graph/testing.md)
- **RAG**: [RAG overview](docs/rag/index.md), [Add documents](docs/rag/documents.md), [Search](docs/rag/search.md), [Use with an Agent](docs/rag/agents.md), [Other databases](docs/rag/custom-stores.md)
- **TypeSafe**: [TypeSafe overview](docs/typesafe/index.md), [Use in a graph](docs/typesafe/graphs.md), [Guard tool calls](docs/typesafe/tool-guard.md), [Record calls](docs/typesafe/records.md)

Deploy

- **Server**: [Overview](docs/server/index.md), [Standalone](docs/server/standalone.md), [Express](docs/server/express.md), [Fastify](docs/server/fastify.md), [Hono](docs/server/hono.md), [Extend the server with Fastify](docs/server/extend-with-fastify.md), [Custom adapter](docs/server/custom-adapter.md), [Authentication](docs/server/auth.md)
- **Client**: [Client overview](docs/client/index.md), [Agents and graphs](docs/client/agents.md), [Sessions](docs/client/sessions.md)

## Plugins

- **Plugins and hooks**: [Plugins overview](plugins/plugins-and-hooks/index.md), [Build a plugin](plugins/plugins-and-hooks/build.md), [Hooks](plugins/plugins-and-hooks/hooks.md), [Suspend and resume](plugins/plugins-and-hooks/suspend-and-resume.md), [State and effects](plugins/plugins-and-hooks/state.md), [Agents, models and storage](plugins/plugins-and-hooks/extend.md)
- [Package and load plugins](plugins/authoring.md)
- **Workspace tools**: [Workspace overview](plugins/workspace-tools/index.md), [Files](plugins/workspace-tools/files.md), [Commands](plugins/workspace-tools/commands.md)
- **Code Mode**: [Code Mode overview](plugins/code-mode/index.md), [Tools and search](plugins/code-mode/tools.md), [Scripts](plugins/code-mode/scripts.md), [Suspend and resume](plugins/code-mode/suspend-and-resume.md)
- [Sandbox](plugins/sandbox.md)
- [Logger](plugins/logger.md)

## Integrations

- Models: [OpenAI](integrations/openai.md)
- Storage: [overview](integrations/storage.md), [libSQL](integrations/libsql.md), [PostgreSQL](integrations/postgresql.md), [MongoDB](integrations/mongodb.md)
- Authentication providers ([setup](docs/server/auth.md)): [API key](integrations/auth-api-key.md), [JWT](integrations/auth-jwt.md), [Clerk](integrations/auth-clerk.md), [Google](integrations/auth-google.md), [Better Auth](integrations/auth-better-auth.md)
- Observability: [OpenTelemetry](integrations/opentelemetry.md)

Provider pages show the package README on the website.

## Reference

- Core API: [Agent](reference/agent.md), [Controller](reference/controller.md), [Session](reference/session.md), [Thread](reference/thread.md), [createTool](reference/create-tool.md), [Messages](reference/messages.md), [Plugin](reference/plugin.md), [Storage](reference/storage.md), [Model provider](reference/model-provider.md), [Testing](reference/testing.md)
- Workflows: [Graph](reference/graph.md), [RAG](reference/rag.md), [TypeSafe](reference/typesafe.md), [Evals](reference/evals.md)
- [Server](reference/server.md), [Client](reference/client.md)
- [Events and hooks](reference/events-and-hooks.md)
- [Decisions](reference/decisions.md)
- [Errors](reference/errors.md)
- [HTTP API](reference/http-api.md)
- [Packages](reference/packages.md)
