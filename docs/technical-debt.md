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
[server guide](../examples/guide/docs/server/index.md) and [package README](../packages/server/README.md).
Existing-server integration and the [client SDK](../examples/guide/docs/client.md)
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
[storage guide](../examples/guide/integrations/storage.md). Additional query capabilities require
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

**Status:** decided (2026-12-15). **Scope:** `@tessar/cli`. Production build and
start remain TD-006.

The CLI is a development tool. It creates projects (`tessar new`), generates files
(`tessar generate`, including `graph`) and runs registered graphs
(`tessar graph`). It never adds packages to a project; when something is missing
it prints what to install.

### Decided

- **The CLI does not run or serve a project.**
  - The old `tessar dev`, which started the standalone server, is removed.
  - A short-lived `tessar server`, and a `tessar dev` script runner with reload,
    were built and then removed.

  Running belongs to the developer:
  - `npm start` for scripts;
  - `await tessar.listen(port?, hostname?)`, or an adapter, for
    HTTP/SSE.

  Integrations consume the HTTP/SSE API and build their own UI.
- **A future `tessar dev` will open a playground** for looking at agents and runs.
  Chat and inspecting stored Sessions, Threads or history belong there, not in CLI
  commands.
  - The playground must never be a project dependency, because production does
    not need it.
  - Whether it is a hosted UI or ships inside the CLI is open.
- **`tessar new` adds no `dev` script and no package.** `tessar generate graph`
  prints the `@tessar/graph` install command and the registration line.

### Gap

- The playground and the `tessar dev` that opens it.
- `@tessar/core/plugin` `PluginManager` can discover, install, update and remove
  plugins, but the CLI has no command for it.
- There is no command to export the OpenAPI document to a file, and no
  environment check.

### Direction

Design the playground first; it decides what `tessar dev` does. Design the other
commands when a concrete use case appears, without adding packages to a project.

## TD-009 — Linux microVM sandbox

**Status:** deferred (2026-12-17) after phase 1. **Scope:** `@tessar/sandbox`
(public since the [sandbox levels design](superpowers/specs/2026-12-17-sandbox-levels-design.md));
the [plan](superpowers/plans/2026-11-26-native-sandbox.md) and
[design](workspace-sandbox-code-mode.md#linux-microvm-sandbox) stay current.

`@tessar/sandbox` ships the `Sandbox` interface with `LocalSandbox` (process
level: bubblewrap on Linux, `sandbox-exec` on macOS) and `DockerSandbox`
(container level), used by Workspace and Code Mode. Its unexported phase-1 boot
runner boots one Firecracker guest and waits for it to shut down; there is no
microVM level yet.

### Gap

- No way to run a command in a guest: no guest agent, vsock protocol or public API.
- No private writable storage, file transfer, default image or image build.
- No jailer, cgroup limits or mediated network, so untrusted code is not supported.
- No remote runner, so Windows and macOS clients cannot use it.
- Testing needs a Linux x86_64 host with `/dev/kvm`; phase 1 ran on WSL2 as root.

### Direction

Resume with phase 2 on a KVM host: a static Rust guest agent over vsock and a
`FirecrackerSandbox` class that implements the existing `Sandbox` interface
(`isolation: "microvm"`; `spawn`, `start`, `close`, and `files` once it runs
remotely) and passes `sandboxConformance` from `@tessar/sandbox/testing`. Then
Workspace and Code Mode use it with no changes. Add the jailer and network policy
before accepting untrusted code, then the remote runner.

## TD-010 — Race-free workspace file confinement

**Status:** open (2026-12-17). **Scope:** `@tessar/workspace` file tools
(`plugins/workspace/src/files/confine.ts`, `read.ts` and `publish.ts`).

With `confine` on, the file tools resolve a path by name (`lstat` and
`fs.realpath.native` on the deepest existing ancestor), check that it is under
the root, and then open, rename or hard-link the target by path with
`node:fs`.

### Gap

- The check and the use are separate steps. A command running at the same
  time, inside a sandbox that can write the root, can swap a directory under
  the root for a symlink to a host path (`~/.ssh`, say) between them, so
  `read_file`, `apply_patch` and `edit_file` may read or write outside the
  root.
- `confine` is therefore not a hard boundary against hostile commands; the
  Workspace README says so.

### Direction

Node has no `openat`/`openat2`, so `RESOLVE_BENEATH` and directory-relative
opens are out of reach without native code. Within `node:fs`:

- On POSIX, walk the path one component at a time and open each with
  `fs.constants.O_NOFOLLOW` (plus `O_DIRECTORY` for directories), refusing
  links, then compare the opened handle's `fstat` device and inode with an
  `lstat` of the same path before using it. This narrows the window but
  still uses paths for the final open, rename and link.
- After opening, check the handle instead of the path: `fstat` the open file
  and compare it with the checked target, and re-resolve the parent after
  staging and before `rename`/`link`, failing when it changed.
- On Windows, Node cannot open relative to a directory handle or refuse
  reparse points per component; only the same re-check approach applies.

A complete fix needs `openat2` (Linux) or handle-relative opens on every
platform, which means native code; until then the README keeps calling
`confine` a guard against mistakes, not against hostile commands.

## TD-011 — Tools read text only, and fail on U+0000

**Status:** open (2026-12-22). **Scope:** `@tessar/workspace` `read_file`,
`exec_command` and `command_output` (`plugins/workspace/src/files/read.ts`,
`text.ts`, `command-output.ts`); core tool results
(`packages/core/src/tools/tool.ts`, `normalizeToolOutput`).

`read_file` returns UTF-8 text. A file that is not valid UTF-8 or holds U+0000
(an image, a PDF, a database, a UTF-16 log) is refused as not text.
`exec_command` decodes output as UTF-8, and core rejects a tool result whose
text holds U+0000 with `InvalidToolResult` (PostgreSQL cannot store it).

### Gap

- The model cannot see an image or read a PDF through `read_file`, although
  providers accept image and document content. It has to fall back to shell
  commands (`file`, `xxd`, `sqlite3`, `unzip -l`), and the error does not
  suggest them.
- A UTF-16 text file, common on Windows, is refused instead of decoded.
- Ordinary commands fail the tool: `git ls-files -z` and `find -print0`
  separate names with U+0000, `cat` on a database or an image prints binary,
  and `type` on a UTF-16 log prints U+0000 after every letter. A developer's
  own tool that returns such text fails the same way.

### Direction

Do these together:

- Classify a file by its content, not its extension, and return the matching
  content part: text for text (decoding UTF-16 with a byte order mark), an image
  part for images, a document part for PDFs, and a short description with
  suggested commands for other binary files. This needs tool results to carry
  image and document parts through core, the provider adapters and storage.
- Summarize binary command output (mostly U+0000 or invalid UTF-8) as one line
  with its byte count and suggested commands instead of decoded bytes.
- Replace U+0000 in text a tool or model produces with U+FFFD in core, where
  lone surrogates are already replaced, so the tool does not fail. Keep
  rejecting U+0000 in structured data: data parts, records, plugin state,
  metadata and graph data.

## Boundaries

Preserve the minimal core and the "anything are plugin" direction. Server,
client, local IPC and presentation capabilities should be optional additions.
Applications retain control of their backend integration, identity/access policy,
deployment and UI choices.
