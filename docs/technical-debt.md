# Technical debt

Tessar targets both CLI agents and agents embedded in applications. This ledger
records missing capabilities and future direction, not implementation designs.
A working terminal example does not establish browser application support.

## TD-002 — Self-hosted server and application/browser client SDK

**Status:** self-hosted server and Express/Hono application integration delivered
(2026-11-05); client HTTP/SSE SDK delivered (2026-11-06). Debt remains open for
the real browser end-to-end flow.
**Scope:** client HTTP/SSE SDK; no change to core Controller/Agent ownership.

### Gap

The optional `@tessar/server` package adds standalone HTTP APIs and accumulated
SSE state around the existing runtime. `@tessar/client` now wraps its runtime APIs,
with typed resource handles, native fetch and accumulated state SSE. Real HTTP
tests cover multiple turns, reconnecting with existing IDs, history/model/records,
independent Session selections, shared Thread viewers, abort and suspension/resume.
The packed client installs alone without core, server or zod, and its browser bundle is
tested without Node globals. Actual browser UI/CORS/reload flow has not yet been
verified, so this debt remains open.

### Direction

- Support independent self-hosting with a server that exposes HTTP APIs for
  interacting with the runtime.
- Provide a browser client SDK for interacting with that server and receiving
  accumulated state in real time.
- Cover the complete application flow: conversations, history, thread/model
  selection, incremental text/reasoning, tool activity, user input/approval and
  continued interaction across multiple turns.
- Address reload, reconnection, recovery and multiple users/tabs without
  confusing conversation identity or execution state.
- Preserve integration into a developer's existing backend, alongside the
  independent self-hosting case.
- Let applications choose their UI and presentation. Browser consumers should
  not need to reconstruct conversation state from individual model/tool events.

Completion requires a working server-to-browser application flow, including
continued interaction after reload or disconnection. CLI-only demonstrations
are insufficient evidence for closing this debt.

The standalone server API and HTTP mapping are documented in the
[server guide](../examples/guide/guides/server.md) and [package README](../packages/server/README.md).
Existing-server integration and the [client SDK](../examples/guide/guides/client.md)
are implemented. Browser UI end-to-end verification is still outstanding.
Independent Agents are exposed without implicit
Controllers; Session/Thread operations use explicitly registered Controllers.

## TD-004 ? Collection query capabilities and Thread execution lists

**Status:** completed for the agreed scope (2026-11-04).

The collection review established that each API needs only capabilities appropriate
for its data. Model/Tool arrays, capability enumeration, Session/Thread paging,
checkpoint/history queries, independent records and vector listing retain their
existing behavior. No universal search/filter/sort/paging contract is required.

The concrete gap was Thread execution inspection: callers had to discover Stream
or Turn IDs before listing related records, and most public wrappers did not
expose the backend's existing status filter.

### Delivered

- `thread.listStreams()`, `listTurns()`, `listModelAttempts()` and
  `listToolExecutions()` list all matching records in the current Thread.
- All four accept optional `{ status, limit, cursor }`, exported as
  `ExecutionListOptions`, and return the existing `{ items, nextCursor }`.
- Stream/Turn relationships remain on returned records. Old required-ID arguments
  are removed without overloads and rejected at runtime. Callers and guides are
  updated; no persistence migration or new backend query implementation is needed.
- Existing Thread scope, deterministic ordering, status-before-paging and
  resource/status-bound cursor checks are preserved.

### Verification

Shared regression coverage verifies multiple Streams/Turns, status filtering,
pagination, cursor binding and Thread/scope isolation on Memory and libSQL.
Core/backend checks: 352 passed, 55 skipped. Affected process/persistence integration
checks: 15 passed. Source/test typecheck, workspace build and dependency boundaries
passed. Live PostgreSQL/MongoDB checks were skipped because no test URLs were
configured; the shared regression runs for those backends when configured.

See the [final API inventory](list-api-review.md) and
[storage guide](../examples/guide/guides/storage.md). Additional query capabilities require
a concrete use case and separate design; they are not outstanding TD-004 work.

## TD-005 — Local IPC and synchronized CLI tabs

**Status:** deferred. **Scope:** optional communication between CLI processes,
independent of the HTTP server/browser client SDK in TD-002.

### Gap

Tessar already supports building and packaging CLI applications. Stream events
and Session subscriptions currently stay within their process. Two CLI tabs
using the same persistent backend do not automatically share live rendering.
Thread ownership protects execution and writes; it does not broadcast UI state.

### Direction

- Support local communication between CLI processes so tabs viewing the same
  conversation can display the same text/reasoning, tool activity and status.
- Allow input from either tab while preserving one active execution per Thread
  and existing input/queue semantics.
- Provide an initial state snapshot and ordered live updates, including when
  another tab joins during streaming or reconnects after disconnection.
- Preserve workspace, conversation and scope boundaries. Sharing a working
  directory alone must not mix unrelated conversations.
- Define connection and runtime lifecycle behavior so disconnecting a viewing
  tab does not inadvertently cancel work used by another tab.
- Keep this optional and outside the minimal execution core. Ordinary CLI use
  must continue to work without an IPC host or HTTP server.

Completion requires two real CLI processes showing synchronized state for the
same conversation without duplicate model/tool execution. Process ownership and
startup, transport, APIs and packaging remain undecided and require a separate
design. A Controller plugin alone does not establish a shared runtime.

## TD-006 — Production build, start and deployment

**Status:** deferred (2026-11-05). **Scope:** production CLI capabilities;
infrastructure and a managed Tessar Cloud are separate concerns.

### Gap

`tessar dev` loads the default Tessar export from `src/index.ts` and runs a local
HTTP server using TypeScript source loading. Tessar does not yet provide a
production artifact, production start command or deployment command.

### Direction

- `tessar build`: produce a runnable JavaScript artifact with the application
  files and dependency information needed for production, including native
  dependencies when used. Do not package credentials or local secrets.
- `tessar start`: load the built artifact without the development TypeScript
  loader, initialize the server, accept deployment environment configuration
  and handle startup failure and bounded shutdown.
- Define production health/readiness, stdout/stderr logging and SSE behavior
  behind a reverse proxy as part of the build/start contract.
- `tessar deploy`: use a developer-selected deployment adapter to deliver the
  artifact to a target and report deployment results. Deployment requires a
  target, but the framework must not require a particular cloud provider.
- Keep infrastructure (servers, containers, networking, databases, domains and
  deployment operations) separate from the framework. A managed Tessar Cloud
  could be a future deployment target; it is not a prerequisite for self-hosting.
- Applications integrating Tessar into their existing backend may retain their
  own build/start/deploy pipeline without using these CLI commands.

Design build and its artifact first, production start second, then the deployment
adapter contract and an explicitly selected target. Command options, artifact
layout, adapters and infrastructure provisioning are not yet decided.

Completion requires building and starting an artifact in a clean production
environment and verifying a deployment through the agreed adapter. Running
`tessar dev` alone is not evidence of production deployment support.

## TD-007 — Workspace documents and original file attachments

**Status:** deferred. **Scope:** document extraction and provider attachments
for tools working with files in a developer-configured workspace.

### Gap

`@tessar/workspace` reads UTF-8 text. `DocumentReader` in `@tessar/rag` already extracts
text from PDF, DOCX and XLSX. A scanned PDF can have no extractable text.
The OpenAI Responses adapter handles file parts in user messages and currently
handles text and JSON in tool results.

### Direction

- Reuse local document extraction when a tool needs text from a document.
- Explore an opt-in fallback for a valid PDF with no extractable text. Let
  the app control whether the original bytes can go to the provider and set a
  file size limit. Keep workspace path validation in effect.
- Support file parts in OpenAI Responses tool outputs with the original tool
  call ID, filename and MIME type. Verify original Word and Excel attachments
  with a compatible provider.

## TD-008 — CLI development workflow

**Status:** deferred (2026-12-13), after the graph CLI commands. **Scope:**
`@tessar/cli` commands for building and running a project locally. Production
build and start remain TD-006.

### Gap

- `tessar new` creates `src/main.ts`, which runs one prompt. It creates no
  `src/index.ts` default `Tessar` export and does not add `@tessar/server`, so
  `tessar dev` does not run on a new project until the developer adds both.
- `tessar dev` loads the project once. It does not watch files or reload, so
  every change needs a manual restart.
- `@tessar/core/plugin` `PluginManager` can discover, install, update and
  remove plugins, but the CLI has no command for it. Only a test fixture
  application uses it.
- No command talks to a registered Agent from the terminal, for example an
  interactive chat with `tessar chat <agentId>`.
- No command inspects stored Sessions, Threads or history. Graph runs gain
  `tessar graph runs`; Agents have no equivalent.
- Generators cover agent, tool, controller, session and plugin. There is no
  `graph` generator.
- There is no command to export the OpenAPI document to a file, and no
  environment check (Node version, `.env` variables, selected backend).

### Direction

- Make `tessar new` produce a project that `tessar dev` runs as created, with
  the `src/index.ts` export and the server dependency, while keeping the
  one-prompt starter.
- Add reload to `tessar dev`. A reload must shut down the previous runtime
  (`Tessar.shutdown()`, bounded) before loading changed source.
- Expose `PluginManager` through CLI commands, keeping its existing directory
  and npm rules.
- Load the project the same way `tessar dev` and `tessar graph` do, so chat,
  stored-state inspection and OpenAPI export use the developer's registered
  runtime and storage in-process.
- Add a `graph` generator that follows the existing generator rules: kebab-case
  names, a `src/graphs` destination, never overwriting files.

Start with the `new` and `dev` gaps: they block a developer's first run. The
other commands need a concrete use case before they are designed.

## Boundaries

Preserve the minimal core and the "anything are plugin" direction. Server,
client, local IPC and presentation capabilities should be optional additions.
Applications retain control of their backend integration, identity/access policy,
deployment and UI choices.
