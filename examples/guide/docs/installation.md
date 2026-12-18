---
title: Installation
description: Set up a Node.js project for Tessar, install the packages, add model credentials and run a TypeScript file.
---

# Installation

This page sets up an empty Node.js project so it can run a Tessar agent. If you would rather generate a ready-made project, use the [CLI](cli.md) instead.

You need Node.js 24.22.1 or newer and an account with a model provider. The examples use OpenAI.

## 1. Create the project

```sh
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module
npm install @tessar/core @tessar/openai zod
```

`@tessar/core` is the SDK, `@tessar/openai` connects it to OpenAI models, and `zod` describes the arguments your tools accept. `type=module` makes Node treat your files as ES modules, which Tessar requires.

## 2. Add credentials

Create a `.env` file in the project folder and keep it out of version control:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=your-model-id
```

Use a model ID that your account can call. Every example that runs an agent makes real model requests, which can cost money.

## 3. Run a TypeScript file

Node 24 runs `.ts` files directly by removing the type annotations. Pass `--env-file` so it loads your credentials:

```sh
node --env-file=.env agent.ts
```

Node does not check types when it runs a file. To check them, add TypeScript with `npm install -D typescript @types/node` and run `npx tsc --noEmit`. Write type-only imports as `import type` (or `import { type X }`), because Node removes types without knowing which imports are types.

## Add more packages later

Install other packages only when you need them, for example `@tessar/server` to serve agents over HTTP or `@tessar/libsql` to keep conversations in a database. Each package has its own version.

## Next

| Goal | Start here |
| --- | --- |
| Write and run your first agent | [Quick start](quick-start.md) |
| Generate a project instead | [CLI](cli.md) |
| See what each package provides | [Reference: Packages](../reference/packages.md) |
