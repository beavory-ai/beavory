# Beavory developer guide

Guides for building CLI agents and embedding agents in applications. They are also published on the Beavory website, in four sections: Docs, Plugins, Integrations and Reference.

## Docs

Getting started

- [Introduction](docs/index.md)
- [Installation](docs/installation.md)
- [Quick start](docs/quick-start.md)
- [CLI](docs/cli.md)

Build

- [Agents](docs/agents.md)
- [Control executions](docs/executions.md)
- [Tools](docs/tools.md)
- [Streaming](docs/streaming.md)
- [Controller](docs/controller.md)
- [Sessions and threads](docs/sessions-and-threads.md)
- [State and checkpoints](docs/state-and-checkpoints.md)

Workflows

- [Graphs](docs/graph.md)
- [RAG](docs/rag.md)
- [TypeSafe](docs/typesafe.md)

Deploy

- [Server](docs/server/index.md): [Standalone](docs/server/standalone.md), [Express](docs/server/express.md), [Fastify](docs/server/fastify.md), [Hono](docs/server/hono.md), [Extend with Fastify](docs/server/extend-with-fastify.md), [Custom adapter](docs/server/custom-adapter.md), [Authentication](docs/server/auth.md)
- [Client](docs/client.md)

## Plugins

- Build a plugin: [Plugins and hooks](plugins/plugins-and-hooks.md), [Package and load plugins](plugins/authoring.md)
- Official plugins: [Workspace tools](plugins/workspace-tools.md), [Logger](plugins/logger.md), [Code Mode](plugins/code-mode.md), [Sandbox](plugins/sandbox.md)
- [Example plugins](plugins/examples.md)

## Integrations

- Models: [OpenAI](integrations/openai.md)
- Storage: [overview](integrations/storage.md), [libSQL](integrations/libsql.md), [PostgreSQL](integrations/postgresql.md), [MongoDB](integrations/mongodb.md)
- Authentication providers ([setup](docs/server/auth.md)): [API key](integrations/auth-api-key.md), [JWT](integrations/auth-jwt.md), [Clerk](integrations/auth-clerk.md), [Google](integrations/auth-google.md), [Better Auth](integrations/auth-better-auth.md)
- Observability: [OpenTelemetry](integrations/opentelemetry.md)

Provider pages show the package README on the website.

## Reference

- Core API: [Agent](reference/agent.md), [Controller](reference/controller.md), [Session](reference/session.md), [Thread](reference/thread.md), [defineTool](reference/define-tool.md), [Messages](reference/messages.md), [Plugin](reference/plugin.md), [Storage](reference/storage.md), [Model provider](reference/model-provider.md), [Testing](reference/testing.md)
- Workflows: [Graph](reference/graph.md), [RAG](reference/rag.md), [TypeSafe](reference/typesafe.md)
- [Server](reference/server.md), [Client](reference/client.md)
- [Events and hooks](reference/events-and-hooks.md)
- [Decisions](reference/decisions.md)
- [Errors](reference/errors.md)
- [HTTP API](reference/http-api.md)
- [Packages](reference/packages.md)
