---
title: Installation
description: Requirements, packages and environment setup for a Tessar project.
---

# Installation

## Requirements

- Node.js 24.22.1 or newer.
- A TypeScript project that uses ES modules.
- A model provider account. The examples use OpenAI.

## Create a project

```sh
npm init -y
npm pkg set type=module
npm install @tessar/core @tessar/openai zod
```

`@tessar/core` is the SDK, `@tessar/openai` is the model adapter and `zod` describes tool inputs.

## Add credentials

Create a `.env` file and keep it out of version control:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=your-model-id
```

Use a model that is available to your account. Node loads the file when you pass `--env-file`:

```sh
node --env-file=.env agent.ts
```

Examples make real model requests and can incur provider charges.

## Optional packages

Add other packages when you need them, for example `npm install @tessar/server` to host agents over HTTP, or `npm install @tessar/opentelemetry` for tracing. The [introduction](index.md#packages) lists them all.

## Next step

[Build your first agent](quick-start.md).
