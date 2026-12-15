---
title: Packages
description: Every published Tessar package, what it provides, and its entry points.
---

# Packages

Install only what your application uses. Core stays minimal; everything else is a package or plugin. Each package has its own version.

## Core and runtime

| Package | Provides | Entries |
| --- | --- | --- |
| `@tessar/core` | Agents, Controllers, Sessions, messages, tools, hooks, state, checkpoints and in-memory storage. | `.`, `./tool`, `./plugin` (Node plugin discovery and npm management), `./testing`, `./testing/storage-conformance` |
| `@tessar/server` | Runtime registration, HTTP and SSE APIs, and application adapters. See [HTTP API](http-api.md). | `.`, `./self-host`, `./fastify`, `./express`, `./hono` |
| `@tessar/client` | Typed HTTP and SSE client for browsers and Node.js. See [Call a server from a client](../guides/client.md). | `.` |
| `@tessar/cli` | `tessar new`, `tessar generate`, `tessar dev`, `tessar server` and `tessar graph`. See [Scaffold a project with the CLI](../guides/cli.md). | binary |

## Models and tools

| Package | Provides | Entries |
| --- | --- | --- |
| `@tessar/openai` | OpenAI Responses, Chat Completions and embedding models. | `.` |
| `@tessar/rag` | Document reading and structure-aware chunking. See [Retrieve with RAG](../guides/rag.md). | `.` |
| `@tessar/graph` | Graph workflows: typed state, conditional and parallel steps, node-level suspend and resume, and stored runs. See [Build workflows with graphs](../guides/graph.md). | `.`, `./testing` (store conformance suite) |
| `@tessar/typesafe` | Typed inference with retries, cancellation and optional record persistence. See [Make decisions with TypeSafe](../guides/typesafe.md). | `.` |
| `@tessar/workspace` | Local file and shell tools. See [Give an agent workspace tools](../guides/workspace-tools.md). | `.` |

## Plugins and observability

| Package | Provides | Entries |
| --- | --- | --- |
| `@tessar/logger` | Structured logging with console and file transports. | `.` |
| `@tessar/opentelemetry` | OpenTelemetry tracing with OTLP, Langfuse and Laminar adapters. See [Trace executions with OpenTelemetry](../guides/opentelemetry.md). | `.` |

## Storage

Pass your own connection to a backend. See [Persist conversations](../guides/storage.md).

| Package | Backend | Entries |
| --- | --- | --- |
| `@tessar/libsql` | libSQL | `.`, `./vector`, `./graph` |
| `@tessar/postgresql` | PostgreSQL | `.`, `./vector`, `./graph` |
| `@tessar/mongodb` | MongoDB | `.`, `./vector`, `./graph` |

The `./vector` entry adds vector and BM25 search. The `./graph` entry adds a graph run store for `@tessar/graph`; see [Store runs](../guides/graph.md#5-store-runs).

## Authentication

Each provider plugs into the server `auth` option. See [Authenticate server requests](../guides/auth.md).

| Package | Provider |
| --- | --- |
| `@tessar/auth-api-key` | API keys |
| `@tessar/auth-jwt` | JSON Web Tokens |
| `@tessar/auth-clerk` | Clerk |
| `@tessar/auth-better-auth` | better-auth |
| `@tessar/auth-google` | Google |
