---
title: Express
description: Mount Tessar's HTTP and SSE routes in an existing Express app with @tessar/server/express.
---

# Express

Goal: serve the runtime from [Export a runtime](index.md#export-a-runtime) inside your Express app.

```sh
npm install @tessar/server express
```

```ts
import express from "express";
import { TessarServer } from "@tessar/server/express";
import tessar from "./index.js";

const app = express();
app.use(express.json());
// Register your own auth and middleware here.
const server = new TessarServer({ app, tessar, prefix: "/tessar" });
await server.init();
app.get("/health", (_, response) => response.json({ ok: true }));
const listener = app.listen(3000);
```

The adapter accepts both parsed and raw request bodies, so `express.json()` before it is fine. Tessar limits its own body reads to 16 MiB, but a parser that runs before Tessar must enforce its own limit.

Options, lifecycle and shutdown order are the same for every adapter: see [Adapter options and lifecycle](custom-adapter.md#options-and-lifecycle).
