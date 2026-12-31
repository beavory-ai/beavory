---
title: Server API
description: The TypeScript API of @beavory/server — the Beavory runtime, the standalone host, the Fastify, Express and Hono adapters, custom adapters, authentication, errors and graph types.
---

# Server API

`@beavory/server` hosts registered Agents, Controllers and graphs over HTTP and SSE. You register them on a `Beavory` instance, then either start the standalone host with `listen()` or mount the instance in an existing app with an adapter. This page lists the TypeScript API. The routes it serves are in the [HTTP API](http-api.md); the task guides start at [Server](../docs/server/index.md).

## Usage example

```ts
import { Agent, Controller } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";
import { END, Graph, last } from "@beavory/graph";
import { LibsqlStorage } from "@beavory/libsql";
import { Beavory } from "@beavory/server";
import Database from "libsql";
import { z } from "zod";

const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});
const assistant = new Agent({ id: "assistant", model });
const support = new Controller({ id: "support", agent: new Agent({ id: "support-agent", model }) });
const review = new Graph({ id: "review", state: { text: last(z.string()) } })
  .node("check", () => ({}))
  .edge("check", END)
  .start("check");
const database = new Database("./app.db");

const beavory = new Beavory({
  agents: [assistant],
  controllers: [support],
  graphs: [review],
  storage: new LibsqlStorage({ database }),
  server: { prefix: "/beavory" },
});

const host = await beavory.listen(8080);
console.log(`Listening at ${host.url}`);
process.once("SIGINT", async () => {
  await host.shutdown(); // also runs beavory.shutdown()
  database.close();
});
```

## Entry points

| Import | Exports |
| --- | --- |
| `@beavory/server` | `Beavory`, `BeavoryServerAdapter`, `BeavoryServerError` and the types `BeavoryOptions`, `ServerOptions`, `BeavoryServerOptions`, `BeavoryRequestHandler`, `AuthProvider`, `AuthOptions`, `AuthorizationContext`, `ServerGraph`, `ServerGraphDescription`, `ServerStorage`. |
| `@beavory/server/fastify` | `BeavoryServer` for a Fastify app. |
| `@beavory/server/express` | `BeavoryServer` for an Express app. Needs the `express` peer dependency. |
| `@beavory/server/hono` | `BeavoryServer` for a Hono app. Needs the `hono` peer dependency. |

`@beavory/core` is a required peer dependency. `@beavory/graph` is an optional peer: the graph routes load it the first time a run starts, so an app without graphs never needs it installed.

## Beavory

The runtime registry. It owns the registered Controllers and independent Agents for its lifetime and serves them on every host.

### Constructor

```ts
new Beavory(options: BeavoryOptions)
```

`Beavory` infers its registrations from `options`, so `getAgent()` and `getGraph()` are typed by registered ID, and it infers `User` from `server.auth.provider` (`any` without `auth`). Write no type arguments. A parameter typed as plain `Beavory` takes every instance.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `agents` | `readonly Agent[]` | `[]` | Agents served without sessions. Their session, thread and record routes answer 404 `SessionsNotSupported`. |
| `controllers` | `readonly Controller[]` | `[]` | Controllers whose Agents get session, thread and record routes. The Agent is served under its own ID; the Controller ID never appears in a URL. |
| `graphs` | `readonly ServerGraph[]` | `[]` | Graphs of `@beavory/graph`. See [Graph types](#graph-types). |
| `evals` | `ServerEvals` | none | An `Evals` of `@beavory/evals`, whose Agents must be registered here too. Serves the [evals routes](http-api.md#evals). See [Serve evals](../docs/evals/server-and-client.md#serve-evals). |
| `storage` | `ServerStorage` | memory | Where every registered Controller, graph and `Evals` without a `storage` of its own keeps its data. A [`MemoryStorage`](storage.md#memorystorage), a [database storage](databases.md#storages), or your own with the methods that the registrations need: `state()`, `graph()`, `evals()`. |
| `server` | `ServerOptions<User>` | `{}` | Hosting options, below. |

You must register at least one Agent, Controller or graph. An Agent ID must be unique across `agents` and the Agents of `controllers`, and Controller and graph IDs must be unique. IDs `.` and `..` are rejected. Unknown fields, a list that is not an array, a duplicate or invalid entry, and invalid `server` options throw `BeavoryServerError` with code `InvalidConfiguration`. A `storage` that something cannot use throws the `BeavoryError` of `@beavory/core` with the same code: it lacks the part, or what it is for already uses another storage or already kept data in memory. A constructor that throws leaves everything as it was, so you can correct the options and try again.

`ServerOptions<User>`:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `auth` | `AuthOptions<User>` | none | Authenticates every built-in route. Without it the routes are open. See [Authentication](#authentication). |
| `prefix` | `string` | `""` | Mount path before `/api` and the OpenAPI path, for example `"/beavory"`. |
| `openapiPath` | `string` | `"/openapi.json"` | Path of the OpenAPI 3.1 document below `prefix`. Must be outside `/api`. |
| `exposeErrors` | `boolean` | `true` | Whether answers carry the text of errors from the model provider, tools, plugins, the database and your callbacks. `false` replaces it with `Runtime request failed`; the server still logs the original. |
| `managePlugins` | `boolean` | `true` without `auth`, `false` with it | Whether callers may [detach and attach plugins](http-api.md#agents) of a running Controller. Otherwise those routes answer 403 `Forbidden`; reading the list is always allowed. |
| `fastifyOptions` | Fastify server options | `{}` | Passed to the Fastify constructor by [`listen()`](#listen) only. `bodyLimit` here replaces the 16 MiB default body limit. |
| `configure` | `(app: FastifyInstance) => void \| Promise<void>` | none | Runs by [`listen()`](#listen) only, inside `prefix` and before the Beavory routes. Add native routes, hooks and plugins here. |

`prefix` and `openapiPath` must start with `/` and have no trailing slash, query, fragment, `.` or `..` segment. Adapters read `auth`, `prefix`, `openapiPath`, `exposeErrors` and `managePlugins`, and ignore `fastifyOptions` and `configure`.

`configure` receives an encapsulated Fastify scope registered under `prefix`; the Beavory routes are registered in a child scope of it, after `configure` resolves. So hooks added to that scope, and plugins wrapped with `fastify-plugin`, also run for the Beavory routes, and they run before Beavory authenticates. The Beavory scope sets its own error handler and replaces the content-type parsers with a JSON-only parser, so the error handler and parsers you add apply to your routes only. A not-found handler set in `configure` answers unknown paths under `prefix`, including unknown paths under `/api`. A route that duplicates a Beavory route or `openapiPath` makes `listen()` reject with Fastify's duplicate route error. See [Extend the server with Fastify](../docs/server/extend-with-fastify.md).

The constructor starts initializing every registered Controller in the background, as if you called `controller.initialize()`. It then attaches a server plugin to each Controller, which records live state for the state routes. `listen()` and adapter `init()` wait for this and reject with the initialization error if a Controller fails. Registering an Agent never creates a Controller or Session.

### Properties

| Name | Type | Description |
| --- | --- | --- |
| `server` | `Readonly<ServerOptions<User>>` | The frozen `server` options. Hosts and adapters read them from here. |
| `"~types"` | `BeavoryTypes` | Type-only, absent at runtime: each registered Agent's context input and output, interrupts, resume `answer` (the interrupt and the responseSchema's input) and tools (`input`, `output`, `progress`), and each graph's `input`, `state`, `context`, `interrupt` and `answer`, by ID. `@beavory/client` reads it through its `Register`. |

### Methods

#### getAgent()

```ts
getAgent(id): Agent
```

Returns a registered Agent, whether it came from `agents` or from a Controller, typed as that Agent: `beavory.getAgent("support").generate()` takes its context and returns its outcome. A literal `id` must be a registered ID; an unknown literal ID is a compile error. An `id` typed as `string`, such as a request parameter, compiles and returns the union of the registered Agents. At runtime an unknown ID throws `AgentNotFound`.

#### listAgents()

```ts
listAgents(): readonly Agent[]
```

Returns every registered Agent once: the Controllers' Agents, then those from `agents`, each in registration order.

#### getController()

```ts
getController(id: string): Controller
```

Returns a registered Controller by its Controller ID. Throws `ControllerNotFound` if none matches.

#### getGraph()

```ts
getGraph(id): Graph
```

Returns the registered graph with that ID, with its type kept, so `getGraph("triage").run()` takes that graph's input. An unknown literal ID is a compile error, and an `id` typed as `string` returns any registered graph; at runtime an unknown ID throws `GraphNotFound`.

#### listGraphs()

```ts
listGraphs(): readonly Graph[]
```

Returns every registered graph, in registration order.

#### listen()

```ts
listen(port?: number, hostname?: string): Promise<SelfHost>
```

Starts the standalone host: a new Fastify app that serves the routes on `hostname:port`. `port` defaults to `4117` and `hostname` to `"127.0.0.1"`; port `0` picks a free port. The host uses `server.prefix`, `openapiPath`, `auth`, `fastifyOptions` and `configure`, and limits request bodies on Beavory routes to 16 MiB unless `fastifyOptions.bodyLimit` is set. Routes you add in `configure` get Fastify's own default (1 MiB) unless you set `fastifyOptions.bodyLimit` or a per-route `bodyLimit`. On the standalone host and the Fastify adapter, an unknown path under `prefix` gets Fastify's default 404 body, not `{ error: ErrorInfo }`.

It resolves to a `SelfHost`:

| Member | Type | Description |
| --- | --- | --- |
| `url` | `string` | The address Fastify listens on, for example `"http://127.0.0.1:4117"`. |
| `shutdown()` | `() => Promise<void>` | Ends open SSE streams, closes the Fastify app and calls `beavory.shutdown()`. Repeated calls share one promise. If cleanup steps fail, it rejects with an `AggregateError`. |

`listen()` runs once per instance. A second call rejects with `AlreadyListening`. It also rejects when a Controller cannot initialize or when the graph or evals part of the storage cannot open, for example because a table name is taken. An invalid port or hostname rejects with `InvalidConfiguration`, and a shut-down instance with `Disposed`. If starting fails, for example because the port is in use, it rejects with the original error and closes only what it opened, so you can call it again. Use an [adapter](#beavoryserver) to serve the runtime inside an app you already have.

#### shutdown()

```ts
shutdown(): Promise<void>
```

Disposes the runtime. It stops running experiments, which can continue later, cancels running graph runs and waits until each is stored as cancelled, ends state streams, disposes every registered Controller and calls `shutdown()` on every independent Agent. Repeated calls share one promise. If disposal fails, it rejects with an `AggregateError`. Shut down hosts and adapters first. Your database connections stay yours: close them after this resolves.

Session handles and their live state are held in the process that serves them. With several processes or replicas, route every request for one Session, including `/state/stream`, to the same process (sticky routing by Session ID). Processes share only what is persisted in storage.

There is no public request-handler method on `Beavory`. To serve it from another framework, extend [`BeavoryServerAdapter`](#beavoryserveradapter), which receives the handler.

## BeavoryServer

Each adapter entry exports a class named `BeavoryServer`. It registers the Beavory routes on an app you own and never listens on a port.

```ts
import { BeavoryServer } from "@beavory/server/express"; // or /fastify, /hono

const server = new BeavoryServer({ app, beavory, prefix: "/beavory" });
await server.init();
```

### Constructor

```ts
new BeavoryServer(options: BeavoryServerOptions<App>)
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `app` (required) | `App` | | The framework app, as listed below. |
| `beavory` (required) | `Beavory` | | The runtime to serve. Anything else throws `InvalidConfiguration`. |
| `prefix` | `string` | `beavory.server.prefix`, else `""` | Mount path. With `"/beavory"`, Agents are at `/beavory/api/agents`. |
| `openapiPath` | `string` | `beavory.server.openapiPath`, else `"/openapi.json"` | OpenAPI document path below `prefix`. Must be outside `/api`. |

Unknown fields, a missing `app` and invalid paths throw `InvalidConfiguration`.

| Entry | `App` | How it mounts |
| --- | --- | --- |
| `@beavory/server/fastify` | A `FastifyInstance` or an encapsulated scope | Registers a Fastify plugin under `prefix` with one native route per endpoint. Hooks and plugins of the parent scope apply. The body limit is the app's `bodyLimit` (Fastify's own default is 1 MiB). It adds a `preClose` hook, so `app.close()` also runs the adapter's `shutdown()`. |
| `@beavory/server/express` | `Express` | Adds one `app.use()` middleware. Requests outside the Beavory paths go to `next()`. It accepts a body already parsed by `express.json()` or another parser, or reads the raw stream. A parser that runs first must enforce its own size limit. |
| `@beavory/server/hono` | `Hono` | Adds one `app.use("*")` middleware that passes other paths on. If your middleware already read the body, it replays Hono's cached body. |

Express and Hono extend [`BeavoryServerAdapter`](#beavoryserveradapter); their handler limits request bodies to 16 MiB. Every adapter applies `beavory.server.auth` to the Beavory routes after your own middleware.

### init()

```ts
init(): Promise<void>
```

Waits for the runtime's Controllers to initialize and for the graph and evals parts of the storage to open, then registers the routes. Call it before the app starts serving; for Fastify, before the app is ready. Repeated calls share one promise. If initialization fails, the adapter shuts itself down and the promise rejects. After `shutdown()` it rejects with `Disposed`.

### shutdown()

```ts
shutdown(): Promise<void>
```

Ends Beavory SSE streams. Later requests to Beavory paths answer 503 `Disposed`. It does not remove middleware, close your listener or dispose the runtime, and the adapter cannot be initialized again. Shutdown order for an app: `server.shutdown()`, close your listener, `beavory.shutdown()`, then close your own database clients. See [Initialize and shut down](../docs/server/custom-adapter.md#initialize-and-shut-down).

## BeavoryServerAdapter

Abstract base class for an adapter to another framework. Its constructor options, `init()` and `shutdown()` are the same as the [framework adapters](#beavoryserver).

```ts
import { BeavoryServerAdapter, type BeavoryRequestHandler } from "@beavory/server";

/** A framework whose middleware takes a Web Request and returns a Response, or undefined to pass it on. */
interface FetchApp {
  use(middleware: (request: Request) => Promise<Response | undefined>): void;
}

class FetchAppServer extends BeavoryServerAdapter<FetchApp> {
  protected registerHandler(handler: BeavoryRequestHandler): void {
    this.app.use(async request => {
      if (!this.accepts(new URL(request.url).pathname)) return undefined;
      return handler(request);
    });
  }
}

const server = new FetchAppServer({ app, beavory, prefix: "/beavory" });
await server.init();
```

| Member | Kind | Description |
| --- | --- | --- |
| `registerHandler(handler)` | abstract, protected | Called once by `init()`. Register `handler` with `this.app`. May return a promise. |
| `accepts(pathname)` | protected | `true` for `prefix + "/api"`, paths below it, and `prefix + openapiPath`. Pass every other request on to the app. |
| `app` | protected, readonly | The `app` from the options. |
| `beavory` | protected, readonly | The runtime. |
| `prefix`, `openapiPath` | protected, readonly | The resolved paths. |

`BeavoryRequestHandler` is `(request: Request) => Promise<Response>`. Give it a Web `Request` with the full URL, including `prefix`, and write the returned `Response` back with its status, headers and streamed body. The handler answers 404 for paths outside `prefix`, 503 `Disposed` after shutdown and errors as `{ error: ErrorInfo }`. It answers `HEAD` on `GET` routes and limits bodies to 16 MiB. Pass the client's disconnect as the request's `signal`: it detaches an SSE viewer without stopping the execution. The [Hono adapter source](https://github.com/beavory-ai/beavory/blob/main/packages/server/src/framework/hono.ts) is a short complete example.

## Authentication

Set `server.auth` to authenticate every built-in route on every host. The OpenAPI document and your own routes are not covered. Beavory provides the contract and checks; you provide the provider and the policy. See [Authentication](../docs/server/auth.md) for the provider packages.

```ts
import { Beavory, type AuthProvider } from "@beavory/server";

type User = { id: string; role: string };

class CookieAuth implements AuthProvider<User> {
  authenticate(request: Request): Promise<User | null> {
    return verifySessionCookie(request.headers.get("cookie")); // your implementation
  }
}

export default new Beavory({
  agents: [assistant],
  server: {
    auth: {
      provider: new CookieAuth(),
      authorize: ({ user, request }) => request.method === "GET" || user.role === "editor",
      scope: user => ({ userId: user.id }),
    },
  },
});
```

### AuthOptions

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` (required) | `AuthProvider<User>` | | Turns a request into a user. |
| `authorize` | `(context: AuthorizationContext<User>) => boolean \| Promise<boolean>` | allow all | Return `false` to deny the request. |
| `scope` | `(user: User) => Scope \| Promise<Scope>` | none | Server-owned scope added to every runtime operation of this user. |

A `provider` without an `authenticate` function, a non-function callback or an unknown field throws `InvalidConfiguration` in the `Beavory` constructor.

### AuthProvider

```ts
interface AuthProvider<User extends object = object> {
  authenticate(request: Request): User | null | Promise<User | null>;
}
```

Return the user as an object, or `null` when credentials are missing or invalid. `User` must be an object type, so `AuthProvider<string>` does not compile. `Beavory` infers `User` from the provider, and `authorize` and `scope` receive it typed. `JwtAuth`, `GoogleAuth` and `ClerkAuth` type it as the output of their optional `claimsSchema`, or as their claims type without one; see [Validate and type the claims](../docs/server/auth.md#validate-and-type-the-claims). The request is a clone, so reading its body does not consume the route's body.

### AuthorizationContext

```ts
interface AuthorizationContext<User> {
  readonly user: User;
  readonly request: Request;
}
```

`request` is a clone of the incoming request.

### What the server does

For each request to a built-in route:

1. Calls `provider.authenticate()`. `null` answers 401 `Unauthorized`. A value that is not a plain object answers 500 `InvalidAuthResult`.
2. Calls `authorize()` if set, with the path in one spelling: the route's, with each parameter as `encodeURIComponent` writes it. `false` answers 403 `Forbidden`; a non-boolean answers 500 `InvalidAuthResult`.
3. Calls `scope()` if set. A result that is not a valid scope object answers 500 `InvalidAuthResult`.
4. Merges that scope into the scope of the request. A client may add other fields, but a field that conflicts with the user's scope answers 403 `Forbidden`. Lists are filtered before pagination, and resources outside the scope answer 404.

An unexpected error thrown by a provider or callback answers 500 with a generic message. SSE requests are checked once, when they open. Without `scope`, all authenticated users share the runtime's data.

## BeavoryServerError

```ts
class BeavoryServerError extends BeavoryError
```

Errors thrown by this package. It has the fields of [`BeavoryError`](errors.md): `code`, `message`, `source` (`"beavory"`) and `toJSON()`, and `name` is `"BeavoryServerError"`. Check it with `BeavoryServerError.isInstance(error)`.

```ts
try {
  await beavory.listen(4117);
} catch (error) {
  if (BeavoryServerError.isInstance(error) && error.code === "AlreadyListening") console.error(error.message);
  else throw error;
}
```

| Code | Thrown by | HTTP status |
| --- | --- | --- |
| `InvalidConfiguration` | `Beavory`, adapter constructors and `listen()` with invalid options | 400 |
| `AgentNotFound`, `ControllerNotFound`, `GraphNotFound` | `getAgent()`, `getController()`, `getGraph()` | 404 |
| `SessionsNotSupported` | Session, thread and record routes for an Agent without a Controller | 404 |
| `GraphRunConflict` | The graph run abort route, for a run this server is not executing | 409 |
| `AlreadyListening` | A second `listen()` | — |
| `Disposed` | `listen()`, `init()` and requests after shutdown | 503 |
| `Unauthorized`, `Forbidden`, `InvalidAuthResult` | Authentication, as above | 401, 403, 500 |

Routes also answer with request codes such as `InvalidRequest`, `NotFound` and `PayloadTooLarge`, and with errors from core and storage. See [Server error codes](errors.md#server-error-codes) and [HTTP status mapping](errors.md#http-status-mapping).

## Graph types

The server reads graphs structurally, so it imports `@beavory/graph` only when a graph runs. In practice, register a `Graph` from `@beavory/graph`.

| Type | Shape |
| --- | --- |
| `ServerGraph` | `{ readonly id: string; describe(): ServerGraphDescription; stream(input: unknown, options: ServerGraphCallOptions): AsyncIterable<{ type: string }> }`, which a `@beavory/graph` `Graph` satisfies. Routes call `stream(input, { scope, runId, maxSteps, context, signal })` for a run, `stream({ resume: { runId, answers } }, { scope, maxSteps, context, signal })` for a resume, and `stream({ recover: { runId } }, { scope, maxSteps, context, signal })` for a recover. The constructor throws `InvalidConfiguration` when `describe` or `stream` is missing. |
| `ServerGraphCallOptions` | `{ scope?: Scope; runId?: string; maxSteps?: number; context: never; signal?: AbortSignal }`: what the routes pass to `stream`. `context` is the request's JSON context, or `undefined`; it is typed `never` so that every `Graph` satisfies `ServerGraph`, whatever context its `contextSchema` takes or requires. |
| `ServerGraphDescription` | `{ id: string; nodes: string[]; mermaid: string; inputJsonSchema: Record<string, unknown>; contextJsonSchema: Record<string, unknown> \| null; interruptions: { id; version; payloadJsonSchema; responseJsonSchema }[] }`. Served by `GET /api/graphs`. |

Graph IDs must be non-empty and unique among graphs. See [Serve graphs over HTTP](../docs/graph/server-and-cli.md#serve-graphs-over-http) and the [graph routes](http-api.md#graphs).

## Related

- [HTTP API](http-api.md): every route, status and convention.
- [Client API](client.md): the typed client for these routes.
- [Server](../docs/server/index.md), [Standalone](../docs/server/standalone.md), [Extend the server with Fastify](../docs/server/extend-with-fastify.md), [Custom adapter](../docs/server/custom-adapter.md) and [Authentication](../docs/server/auth.md) guides.
- [Errors](errors.md), [Controller](controller.md), [Agent](agent.md).
