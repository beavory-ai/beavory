---
title: Hono
description: Serve Tessar's HTTP and SSE routes from an existing Hono app with @tessar/server/hono.
---

# Hono

Goal: serve the runtime from [Export a runtime](index.md#export-a-runtime) inside your Hono app.

```sh
npm install @tessar/server hono @hono/node-server
```

```ts
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { TessarServer } from "@tessar/server/hono";
import tessar from "./index.js";

const app = new Hono();
// Register your own auth and middleware here.
const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
serve({ fetch: app.fetch, port: 3000 });
```

The adapter registers one middleware that handles only Tessar paths and passes every other request on. Serve the app with whatever your project already uses; `@hono/node-server` is one choice for Node. If your middleware reads the request body first, the adapter replays Hono's cached body.

Options, lifecycle and shutdown order are the same for every adapter: see [Adapter options and lifecycle](custom-adapter.md#options-and-lifecycle).
