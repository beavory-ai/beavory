# Beavory developer guide

Guides for building CLI agents and embedding agents in applications. They are also published on the Beavory website, in four sections: Docs, Plugins, Integrations and Reference.

## Docs

Getting started

- [Introduction](docs/index.md)
- [Installation](docs/installation.md)
- [Quick start](docs/quick-start.md)
- **CLI**: [CLI overview](docs/cli/index.md), [Create a project](docs/cli/create.md), [Generate files](docs/cli/generate.md), [Run graphs](docs/cli/graphs.md)

Build

- **Agents**: [Agents overview](docs/agents/index.md), [Instructions](docs/agents/instructions.md), [Models](docs/agents/models.md), [Results and messages](docs/agents/messages.md), [Tools overview](docs/agents/tools/index.md), [Streaming](docs/agents/streaming.md), [Structured output](docs/agents/structured-output.md), [Suspend and resume](docs/agents/suspend-and-resume.md), [Signals](docs/agents/signals.md), [Limits](docs/agents/limits.md), [Cancel a run](docs/agents/cancel.md), [Errors and retries](docs/agents/errors-and-retries.md), [Recover after a crash](docs/agents/recovery.md), [Request data](docs/agents/request-context.md), [Scripts and request handlers](docs/agents/scripts-and-handlers.md)
- **Tools**: [Tools overview](docs/agents/tools/index.md), [Input and results](docs/agents/tools/input-and-results.md), [Tool errors](docs/agents/tools/errors.md), [Recover a tool call](docs/agents/tools/recovery.md), [Run tools in parallel](docs/agents/tools/concurrency.md), [Agents as tools](docs/agents/tools/agents-as-tools.md), [Cancel a tool](docs/agents/tools/cancellation.md), [Tool hooks](docs/agents/tools/hooks.md), [Tool progress](docs/agents/tools/progress.md)
- **Controller**: [Controller overview](docs/controller/index.md), [Start and shut down](docs/controller/lifecycle.md), [Add plugins](docs/controller/plugins.md), [Choose storage](docs/controller/storage.md), [Create and restore Sessions](docs/controller/sessions.md), [Users and processes](docs/controller/users-and-processes.md), [Direct Agent calls](docs/controller/direct-calls.md), [Controller errors](docs/controller/errors.md)
- **Sessions**: [Sessions overview](docs/sessions/index.md), [Send messages](docs/sessions/messages.md), [Message queue](docs/sessions/queue.md), [Stream answers](docs/sessions/streaming.md), [History and state](docs/sessions/history-and-state.md), [Structured output](docs/sessions/structured-output.md), [Signals](docs/sessions/signals.md), [Threads](docs/sessions/threads.md), [Fork a conversation](docs/sessions/fork.md), [Session model](docs/sessions/models.md), [Users and scopes](docs/sessions/scopes.md), [Suspend and resume](docs/sessions/suspend-and-resume.md), [Restore after a restart](docs/sessions/restore.md), [Errors and retries](docs/sessions/errors-and-retries.md), [Recover after a crash](docs/sessions/recovery.md), [Stop and close](docs/sessions/stop-and-close.md)
- **Storage**: [Storage overview](docs/storage/index.md), [Checkpoints](docs/storage/checkpoints.md), [Several processes](docs/storage/leases.md), [Records](docs/storage/records.md)

Workflows

- **Graphs**: [Graphs overview](docs/graph/index.md), [State, nodes and routes](docs/graph/state-and-nodes.md), [Sequential steps](docs/graph/sequential.md), [Conditional routes](docs/graph/conditional.md), [Loops](docs/graph/loops.md), [Parallel steps](docs/graph/parallel.md), [Agents in a graph](docs/graph/agents.md), [How a run executes](docs/graph/execution.md), [Input and run context](docs/graph/context-and-input.md), [Stream progress](docs/graph/streaming.md), [Suspend and resume](docs/graph/suspend-and-resume.md), [Errors and retries](docs/graph/errors.md), [Store runs](docs/graph/storage.md), [Types from the graph](docs/graph/types.md), [Server and CLI](docs/graph/server-and-cli.md), [Test a graph](docs/graph/testing.md), [Choose a pattern](docs/graph/patterns.md)
- **RAG**: [RAG overview](docs/rag/index.md), [Read documents](docs/rag/documents.md), [Split into chunks](docs/rag/chunking.md), [Store chunks](docs/rag/vector-stores.md), [Search](docs/rag/search.md), [Use with an Agent](docs/rag/agents.md), [Rerank results](docs/rag/reranking.md), [Other databases](docs/rag/custom-stores.md), [Embedding models](docs/rag/embeddings.md), [Test RAG](docs/rag/testing.md), [RAG errors](docs/rag/errors.md)
- **TypeSafe**: [TypeSafe overview](docs/typesafe/index.md), [Ask questions](docs/typesafe/questions.md), [Use in a graph](docs/typesafe/graphs.md), [Guard tool calls](docs/typesafe/tool-guard.md), [Record calls](docs/typesafe/records.md), [Errors and configuration](docs/typesafe/errors-and-configuration.md)

Deploy

- **Server**: [Overview](docs/server/index.md), [Standalone](docs/server/standalone.md), [Express](docs/server/express.md), [Fastify](docs/server/fastify.md), [Hono](docs/server/hono.md), [Extend the server with Fastify](docs/server/extend-with-fastify.md), [Custom adapter](docs/server/custom-adapter.md), [Authentication](docs/server/auth.md)
- **Client**: [Client overview](docs/client/index.md), [Types from your server](docs/client/types.md), [Authentication and CORS](docs/client/auth-and-cors.md), [Run Agents](docs/client/agents.md), [Sessions](docs/client/sessions.md), [Reconnect](docs/client/reconnect.md), [Suspend and resume](docs/client/suspend-and-resume.md), [Cancel runs](docs/client/cancel.md), [Run graphs](docs/client/graphs.md), [Store records](docs/client/records.md), [Client errors](docs/client/errors.md)

## Plugins

- **Plugins and hooks**: [Plugins overview](plugins/plugins-and-hooks/index.md), [How hooks work](plugins/plugins-and-hooks/hooks.md), [Prompts and input](plugins/plugins-and-hooks/prompts-and-input.md), [Tool calls](plugins/plugins-and-hooks/tool-calls.md), [Suspend and resume](plugins/plugins-and-hooks/suspend-and-resume.md), [Control the loop](plugins/plugins-and-hooks/loop-control.md), [Plugin state](plugins/plugins-and-hooks/state.md), [Effects](plugins/plugins-and-hooks/effects.md), [Session gates](plugins/plugins-and-hooks/session-gates.md), [Attach and test plugins](plugins/plugins-and-hooks/manage.md)
- [Package and load plugins](plugins/authoring.md)
- **Workspace tools**: [Workspace overview](plugins/workspace-tools/index.md), [Files](plugins/workspace-tools/files.md), [Commands](plugins/workspace-tools/commands.md), [Configure and approve](plugins/workspace-tools/configure.md), [Recover an edit](plugins/workspace-tools/recovery.md)
- **Code Mode**: [Code Mode overview](plugins/code-mode/index.md), [Tools and search](plugins/code-mode/tools.md), [Scripts](plugins/code-mode/scripts.md), [Suspend and resume](plugins/code-mode/suspend-and-resume.md), [Hooks and control](plugins/code-mode/hooks.md), [Use without the plugin](plugins/code-mode/without-plugin.md)
- **Sandbox**: [Sandbox overview](plugins/sandbox/index.md), [LocalSandbox](plugins/sandbox/local.md), [DockerSandbox](plugins/sandbox/docker.md), [Start, use and close](plugins/sandbox/lifecycle.md), [Network and secrets](plugins/sandbox/access.md), [Sandbox errors](plugins/sandbox/errors.md), [Write your own](plugins/sandbox/custom.md)
- [Logger](plugins/logger.md)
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
