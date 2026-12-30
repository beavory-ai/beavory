---
title: Packages
description: Every published Beavory package, what it provides, and its entry points.
---

# Packages

Install only what your application uses. Core stays minimal; everything else is a package or plugin. Each package has its own version.

## Core and runtime

| Package | Provides | Entries |
| --- | --- | --- |
| `@beavory/core` | Agents, Controllers, Sessions, messages, tools, hooks, state, checkpoints and in-memory storage. | `.`, `./tool`, `./plugin` (Node plugin discovery and npm management), `./testing`, `./testing/storage-conformance` |
| `@beavory/server` | Runtime registration, HTTP and SSE APIs, and application adapters. See [HTTP API](http-api.md). | `.`, `./fastify`, `./express`, `./hono` |
| `@beavory/client` | Typed HTTP and SSE client for browsers and Node.js. See [Call a server from a client](../docs/client/index.md). | `.` |
| `@beavory/cli` | `beavory new`, `beavory generate` and `beavory graph`. See [Scaffold a project with the CLI](../docs/cli.md). | binary |

## Models and tools

| Package | Provides | Entries |
| --- | --- | --- |
| `@beavory/openai` | OpenAI Responses, Chat Completions and embedding models. | `.` |
| `@beavory/rag` | Document reading and structure-aware chunking. See [Retrieve with RAG](../docs/rag/index.md) and the [RAG reference](rag.md). | `.` |
| `@beavory/graph` | Graph workflows: typed state, conditional and parallel steps, node-level suspend and resume, and stored runs. See [Build workflows with graphs](../docs/graph/index.md). | `.`, `./testing` (store conformance suite) |
| `@beavory/evals` | Evaluations: datasets, experiments that run the real Agent with saved tool results, scoring and comparing; scores of real runs and feedback. See [Evals](../docs/evals/index.md) and the [Evals reference](evals.md). | `.`, `./testing` (store conformance suite) |
| `@beavory/typesafe` | Typed inference with retries, cancellation and optional record persistence. See [Make decisions with TypeSafe](../docs/typesafe/index.md) and the [TypeSafe reference](typesafe.md). | `.` |
| `@beavory/workspace` | Local file and shell tools. See [Give an agent workspace tools](../plugins/workspace-tools/index.md). | `.` |
| `@beavory/code-mode` | Code Mode: the model writes one script that calls many tools, and finds them with `codemode.search` and `codemode.describe`. See [Code Mode](../plugins/code-mode/index.md). | `.` |
| `@beavory/sandbox` | The `Sandbox` interface, `LocalSandbox` and `DockerSandbox` for Workspace commands and Code Mode scripts, or one sandbox per user. See [Sandbox](../plugins/sandbox.md). | `.`, `./testing` (sandbox conformance suite) |

## Plugins and observability

| Package | Provides | Entries |
| --- | --- | --- |
| `@beavory/logger` | Structured logging with console and file transports. | `.` |
| `@beavory/opentelemetry` | OpenTelemetry tracing with OTLP, Langfuse and Laminar adapters. See [Trace executions with OpenTelemetry](../integrations/opentelemetry.md). | `.` |

## Storage

Pass your own connection to a backend. See [Persist conversations](../integrations/storage.md).

| Package | Backend | Entries |
| --- | --- | --- |
| `@beavory/libsql` | libSQL | `.`, `./vector`, `./graph`, `./evals` |
| `@beavory/postgresql` | PostgreSQL | `.`, `./vector`, `./graph`, `./evals` |
| `@beavory/mongodb` | MongoDB | `.`, `./vector`, `./graph`, `./evals` |

The `./vector` entry adds vector and BM25 search. The `./graph` entry adds a graph run store for `@beavory/graph`; see [Store runs](../docs/graph/storage.md#use-a-graph-store). The `./evals` entry adds a store for `@beavory/evals`; see [Keep the results](../docs/evals/index.md#keep-the-results).

## Authentication

Each provider plugs into the server `auth` option. See [Authenticate server requests](../docs/server/auth.md).

| Package | Provider |
| --- | --- |
| `@beavory/auth-api-key` | API keys |
| `@beavory/auth-jwt` | JSON Web Tokens |
| `@beavory/auth-clerk` | Clerk |
| `@beavory/auth-better-auth` | better-auth |
| `@beavory/auth-google` | Google |
