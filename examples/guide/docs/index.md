---
title: Introduction
description: What Tessar is, how Agent, Controller and Session fit together, and which package to install for what.
---

# Introduction

Tessar is a TypeScript framework and SDK for building CLI agents and embedding agents in your own applications. Its core is small on purpose: it provides the agent loop, messages, hooks, state and checkpoints. Everything else, such as storage, tracing and workspace tools, is a plugin.

## Grow as you need

Start with the smallest piece and add the next one only when you need it.

| API | Use it for |
| --- | --- |
| `Agent` | A model, instructions, tools, and `generate()` or `stream()`. Runs on its own. |
| `Controller` | Plugin registration, shared services and storage lifecycle. Owns one Agent. |
| `Session` | A continuing conversation: queued follow-ups, subscriptions, model and thread selection. |
| `Thread` | Conversation history, checkpoints, forks and execution records. |

An `Agent` is enough for a script or a single request. Add a `Controller` when you want plugins, and a `Session` when you want a conversation that continues.

## Packages

Install only what your application uses.

| Package | Provides |
| --- | --- |
| `@tessar/core` | Agent, Controller, Session, messages, tools, hooks, state and in-memory storage |
| `@tessar/openai` | OpenAI Responses, Chat Completions and embedding adapters |
| `@tessar/server` | Standalone HTTP and SSE APIs, plus Express and Hono adapters |
| `@tessar/client` | Typed HTTP and SSE client for Tessar servers |
| `@tessar/cli` | Project scaffolding with `tessar new` and `tessar generate` |
| `@tessar/opentelemetry` | OTLP tracing with Langfuse and Laminar adapters |
| `@tessar/typesafe` | Typed inference for classification, routing and decisions |
| `@tessar/rag` | Document reading and structure-aware chunking |
| `@tessar/workspace` | Local workspace tools: read, edit, patch and run commands |
| `@tessar/sandbox` | Sandboxes for commands: `LocalSandbox`, `DockerSandbox` and a conformance suite |
| `@tessar/code-mode` | A `codemode` tool for JavaScript that calls your tools |
| `@tessar/logger` | Structured logging with console and file transports |
| `@tessar/libsql`, `@tessar/postgresql`, `@tessar/mongodb` | Durable state and checkpoint storage |

Tessar is an early 0.x SDK, so APIs can change between releases.

## Next steps

- [Install Tessar](installation.md) and set up a project.
- [Build your first agent](quick-start.md) with a tool, `generate()` and `stream()`.
- Read the [project README](../README.md) for the full guide index.
