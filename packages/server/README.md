# @beavory/server

Beavory runtime registration, standalone HTTP/SSE hosting and application adapters.
Requires Node.js >=24.22.1.

Optional `server.auth` accepts an `AuthProvider` and optional `authorize` and `scope`
callbacks. It protects built-in runtime endpoints; custom routes and OpenAPI remain
developer-owned. See the [authentication guide](../../examples/guide/docs/server/auth.md) for
custom providers and integrations under `integrations/auth/`.

## Runtime and standalone development

Install `@beavory/core`, `@beavory/server` and your provider. Export a Beavory instance
from `src/index.ts`:

```ts
import { Beavory } from "@beavory/server";
import { assistant } from "./agents/assistant.js";

export default new Beavory({ agents: [assistant] });
```

```ts
// src/server.ts
import beavory from "./index.js";

const server = await beavory.listen(); // or beavory.listen(8080, "0.0.0.0")
console.log(`Beavory listening at ${server.url}`);
process.once("SIGINT", () => void server.shutdown());
```

`beavory.listen(port?, hostname?)` registers the HTTP routes on Fastify and listens
on `127.0.0.1:4117` by default; port `0` selects a free port. Call it once per
runtime; a second call rejects with `AlreadyListening`. Build and run it like any Node program. There is no playground in
this release.

`new Beavory()` registers and begins initializing runtimes; it does not open a port.
Register arrays of Agents, Controllers, or both. Independent Agents stay independent;
Beavory never creates Controllers or Sessions for them. Controllers retain their
existing one-Agent core relationship and configured plugins/storage. Do not register
the same Agent separately and through a Controller. Plugin-registered subagents are
not automatically exposed as server resources.

`beavory.getAgent(id)` and `beavory.getController(id)` return the registered instances,
including Controller-owned Agents; `getAgent` is typed by registered id, and
`beavory.listAgents()` returns every registered Agent. Missing IDs throw `BeavoryServerError` with
`AgentNotFound` or `ControllerNotFound`. For SDK use before adapter initialization,
await the Controller's existing `initialize()` method before executing operations
on a Controller-owned Agent. Independent Agents use their normal core lifecycle.
Agent descriptors carry `links.sessions` only when a Controller is registered for
them; Session, Thread and records APIs require one and otherwise answer 404
`SessionsNotSupported`. Controllers are an SDK concept and do not appear in URLs. Direct independent Agent calls do not gain Session
queues, persisted conversation history or model selection from an implicit host.
`beavory.shutdown()` stops running experiments, disposes explicit Controllers and shuts down independent Agents.

Optional `server` configuration contains `prefix`, `openapiPath`, `auth`,
`fastifyOptions` and `configure`; adapters read the first three. The listening
address belongs to `listen()`. `server.shutdown()` stops HTTP/SSE, then calls
`beavory.shutdown()`. A failed `listen()`, such as a port in use, rejects with
the original error and keeps the runtime, so you can call `listen()` again.
Borrowed database connections remain developer-owned.

```ts
export default new Beavory({
  agents: [assistant],
  server: {
    prefix: "/beavory",
    fastifyOptions: { logger: true },
    configure(app) {
      app.addHook("onRequest", async (_request, reply) => {
        reply.header("x-service", "assistant");
      });
      app.get("/health", async () => ({ ok: true }));
    },
  },
});
```

`fastifyOptions` goes to the Fastify constructor. `configure(app)` runs before
listening in the configured prefix and accepts native routes, plugins, hooks,
schemas, decorators and error handlers. A hook added directly to `app` applies
to built-in endpoints below that scope. Registered plugins use Fastify's own
encapsulation rules. Install the Fastify plugins your project uses. `listen()`
owns listening; the `shutdown()` it returns closes it. See [Fastify Server](https://fastify.dev/docs/latest/Reference/Server/).

## Existing applications

Fastify, Express and Hono adapters expose the same built-in API and OpenAPI JSON document.
The application owns auth, middleware ordering, the HTTP listener and its port.
Adapters never call `listen()` or change `process.exitCode`.

```ts
import Fastify from "fastify";
import { BeavoryServer } from "@beavory/server/fastify";
import { beavory } from "./beavory.js";

const app = Fastify();
// Register the application's hooks, plugins and routes here.
const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
await server.init();
await app.listen({ port: 3000 });
```

The Fastify adapter registers the Beavory routes in a Fastify plugin under `prefix`.
Call `init()` before the application boots. The parent Fastify scope supplies hooks
and body limits. `app.close()` ends Beavory SSE through a Fastify lifecycle hook.
Call `beavory.shutdown()` when the application is ready to dispose the runtime.

```ts
import express from "express";
import { BeavoryServer } from "@beavory/server/express";
import { beavory } from "./beavory.js";

const app = express();
app.use(express.json());
// Register application auth/middleware here.
const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
await server.init();
app.get("/health", (_, response) => response.json({ ok: true }));
const listener = app.listen(3000);
```

Your application supplies Express or Hono. Both frameworks are optional peers.
For Hono use `BeavoryServer` from `@beavory/server/hono`, pass your Hono app,
call `await server.init()`, then use your application's Hono serving mechanism.
Run the application with its normal command.

`server.init()` registers routes or a request handler after runtime initialization.
Repeated calls share initialization; failures reject. Shutdown is idempotent and
prevents further requests through the adapter (503); it does not remove framework
middleware, close the application listener, dispose shared runtime or abort SDK
execution. Re-initializing a shut-down adapter rejects. At application shutdown,
close SSE with `await server.shutdown()`, stop your listener, then
`await beavory.shutdown()`. Close your own database client last.

`prefix` defaults to empty. With `prefix: "/beavory"`, the Agents endpoint is
`/beavory/api/agents`. `openapiPath` defaults to `/openapi.json`, so the document is
`/beavory/openapi.json`. Paths must start with `/`, contain no query/fragment or
trailing slash, and OpenAPI must be outside `/api`. Omitted options use the Beavory
server configuration. OpenAPI 3.1 describes built-in routes, parameters, request
bodies, success/error responses and SSE. Provider-specific payloads remain open
objects. Custom application routes are not automatically documented. Swagger UI
is deferred to the self-hosted playground work.

## Custom adapters

Unsupported frameworks extend the root export; no separate adapter package is required:

```ts
import { BeavoryServerAdapter, type BeavoryRequestHandler } from "@beavory/server";

class CustomServer extends BeavoryServerAdapter<MyApp> {
  protected registerHandler(handler: BeavoryRequestHandler): void {
    // Register with this.app, converting its requests to standard Web Request
    // and writing the returned Response, including streamed bodies.
  }
}
```

The base class supplies `protected accepts(pathname)` to select only Beavory paths;
other requests must continue through the application. Preserve URL/method/headers,
body and cancellation, then response status/headers, streaming and backpressure.
When JSON parsing middleware already consumed the body, rebuild it from the parsed
value. The built-in Express bridge covers both parsed and raw request bodies.
A client disconnect detaches an SSE viewer; it does not abort or replay execution.

## HTTP resources

SDK JSON results retain their shapes: arrays, `{ items, nextCursor }` pages,
`RuntimeState` and `StreamOutcome`. Class handles become explicit descriptors.
Commands accept JSON, IDs are path segments, and list options are query parameters.
Beavory rejects `.` and `..` when registering HTTP Agents or graphs and when an HTTP request creates a path-addressed resource.
Structured `scope` is JSON encoded. Created resources return 201, admission
receipts 202, successful void operations 204. Errors return `{ error: ErrorInfo }`.
`/generate` answers 200 with the outcome for every run that ran, including a
`failed` run after a provider failure. Thrown provider errors map to 502, storage unavailable to 503, conflicts/busy to 409,
missing resources to 404 and invalid requests to 400. Unexpected failures return
a generic public message; diagnostics retain the original exception.
The same safe ErrorInfo serialization applies to state, SSE, generation outcomes
and execution records. Closing or invalidating a Session ends its SSE connections;
reconnect restores the current handle without replaying failed input.

| Namespace | Operations |
| --- | --- |
| `/api/agents` | List; `/:agentId` configuration; `/tools`; POST `/generate`, `/stream` (body `{ input }`, `{ resume }` or `{ recover }`, plus `options` and `callId`), `/signals`; POST `/streams/:streamId/abort`, `/calls/:callId/abort` |
| `/api/agents/:agentId/sessions` | GET list; POST create; `/:sessionId` descriptor |
| Session suffix | POST `/dispose`, `/follow-up`, `/resume`, `/recover`, `/signals`, `/abort`; GET `/state`, `/state/stream`, `/queue`, `/model`, `/models`; PUT `/model` (switch), `/model/effort`; PUT `/thread` (switch) |
| Session `/threads` | GET list; POST create; `/:threadId` descriptor |
| Thread suffix | PATCH Thread `{ title }` (rename); DELETE Thread, `?permanent=true` purges an already deleted Thread; POST `/fork`; GET `/snapshot`, `/history`, `/checkpoints`, `/streams`, `/turns`, `/model-attempts`, `/tool-executions`, `/interrupts` |
| Thread item suffix | GET `/checkpoints/:checkpointId`, `/streams/:streamId`, `/interrupts/:interruptId` |
| `/api/agents/:agentId/records/:namespace` | POST append; GET list; GET `/:recordId`. Only namespaces registered with `defineRecord` (Controller `records` or a plugin) are served; others answer 404 |
| `/api/graphs` | List; `/:graphId` descriptor; POST `/run`, `/stream` (`{ input }` or `{ resume }`, with `options`; `/stream` sends `beavory-run-id`); GET `/runs`; `/runs/:runId` GET, DELETE; GET `/steps`; POST `/abort` |
| `/api/evals/datasets` | GET list; POST create; `/:datasetId` GET, PATCH, DELETE; `/:datasetId/cases` GET list, POST create, POST `/from-run`; `/:datasetId/experiments` GET list, POST start. Only with `new Beavory({ evals })`, an `Evals` of `@beavory/evals`; others answer 404 |
| `/api/evals/scorers` | GET the scorers that datasets may name |
| `/api/evals/cases/:caseId` | GET, PATCH, DELETE |
| `/api/evals/experiments/:experimentId` | GET, DELETE; GET `/results`, `/compare?baselineId=`; POST `/answer`, `/continue`, `/cancel`. Starting answers at once; read the experiment until it ended or waits |
| `/api/evals/scores` | GET scores of real runs and feedback, `/summary?agentId=`; DELETE `/:streamId` |
| `/api/evals/feedback` | POST what a user thought of a run |

History accepts `limit`, `cursor` and `atCheckpointId`. Execution lists accept
`status`, `limit` and `cursor`, with the SDK's existing bounds and cursor binding.

Session input queues and selections are independent. Sessions selecting the same
Thread see its admitted execution state. SSE sends `event: state.changed` with
an EventEnvelope containing `payload.state`, followed by current updates.
Reconnect receives a fresh snapshot; event IDs are observation markers, not replay
cursors. Disconnecting never aborts/replays execution. Explicit abort is separate.
The Agent abort route can also cancel an execution waiting for approval after its
response has ended, as long as the current runtime still holds that execution.
For persisted work after restart, use the Session API.
Idle Session handles use a least-recently-used cache capped at 100 handles and
16 MiB of estimated serialized state/metadata. Requests, SSE viewers, unfinished
executions, interruptions and queued input keep their handles pinned. Eviction
disposes the local handle; persisted Session/Thread data remains available for restoration.
These are idle-cache limits, not a total memory limit for active work or storage.
Slow viewers retain only one pending latest snapshot. Direct Agent SSE keeps
draining the SDK iterator after the viewer disconnects.
If the SDK iterator exceeds its event buffer, SSE ends with a viewer-local
`failed` state containing `ConsumerTooSlow`. This does not abort the execution or
change its persisted status; a Session can still read its actual state/result.
Pending input capacity errors return HTTP 429 with code `InputQueueFull`; rejected
input is not admitted. Beavory shutdown clears cached handles and ends Session viewers.

The Session handle cache and the live state behind `/state/stream` belong to one
process. With several processes or replicas behind a load balancer, route every
`/api/agents/:agentId/sessions/:sessionId/...` request, including its SSE, to the
same process (sticky routing by Session ID), and send Agent abort requests to the
process running that execution. Other processes do not see its live state changes;
only persisted data is shared, through your storage backend.

Every `POST`, `PUT` and `PATCH` must send `content-type: application/json`
(parameters such as `charset` are allowed, and so is any `application/*+json` type),
even when the route takes no body; any other type, or none, answers 415
`UnsupportedMediaType` before authentication.

Built-in JSON endpoints limit request bodies to 16 MiB of UTF-8 bytes and return
HTTP 413 with code `PayloadTooLarge` above that limit. Streaming reads enforce the
limit even without Content-Length or when its value understates the body size.
The counting boundary is installed before Beavory middleware/auth, including request
clones read by auth callbacks. This is separate from the 4 MiB pending-input budget.
Express or developer middleware that parses a body before entering Beavory must
enforce its own read limit; custom routes remain developer-owned.

Memory storage is lost on restart. Durable storage restores persisted data;
unfinished work requires explicit resume/recover. HTTP accepts JSON model IDs/refs,
not executable adapters, callbacks or AbortSignal. Constructors, plugins/hooks,
Controller lifecycle and Thread handle disposal remain local configuration.
No RAG, browser UI, authentication service or CLI watch mode is added by this package.
Remote consumers can use the separate [@beavory/client](../client/README.md) HTTP/SSE SDK.

See the [server guide](../../examples/guide/docs/server/index.md) for a complete usage flow.

Server-owned validation and resource errors use the exported `BeavoryServerError`,
which extends `BeavoryError` from core. Core, provider and I/O exceptions retain
their original types and origins; HTTP responses use the safe serialization above.
