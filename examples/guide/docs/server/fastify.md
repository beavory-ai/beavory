---
title: Fastify
description: Register Tessar's HTTP and SSE routes as a plugin in an existing Fastify app with @tessar/server/fastify.
---

# Fastify

Goal: serve the runtime from [Export a runtime](index.md#export-a-runtime) inside your Fastify app.

```sh
npm install @tessar/server fastify
```

```ts
import Fastify from "fastify";
import { TessarServer } from "@tessar/server/fastify";
import tessar from "./index.js";

const app = Fastify();
// Register your own hooks, plugins and routes here.
const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
await app.listen({ port: 3000 });
```

The adapter registers the Tessar routes in a Fastify plugin under `prefix`. Call `init()` before the application boots. The parent Fastify scope supplies hooks and body limits, and `app.close()` ends Tessar SSE through a Fastify lifecycle hook. Call `tessar.shutdown()` when the application is ready to dispose the runtime.

Options, lifecycle and shutdown order are the same for every adapter: see [Adapter options and lifecycle](custom-adapter.md#options-and-lifecycle).
