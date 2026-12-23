# Contributing to Tessar

This page is for contributors and maintainers working on the SDK itself. To use
Tessar in an application, start with the [developer guides](examples/guide/README.md).

## Local development

Requires Node.js >=24.22.1 and pnpm 11.5.3.

Standalone plugins live in `plugins/<name>` and publish as `@tessar/<name>`.
Database plugins live in `plugins/database/<backend>` and keep the package names
`@tessar/libsql`, `@tessar/postgresql` and `@tessar/mongodb`.
Authentication integrations live in `integrations/auth/<provider>` and publish as
`@tessar/auth-<provider>`. Workspace discovery, builds, tests and releases include
these packages alongside `packages/*`; integrations depend on the public server
contract rather than adding provider dependencies to the server.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test --maxWorkers 4
pnpm test:integration --maxWorkers 4
pnpm check:boundaries
```

The private applications in `tests/fixtures/apps/cli` and
`tests/fixtures/apps/headless` are consumers used by integration tests. Keep their
sources in the repository; build outputs and `node_modules` remain ignored. They are not
included in npm releases.

For real database tests, set `TESSAR_TEST_POSTGRES_URL` and
`TESSAR_TEST_MONGODB_URL` in the environment or ignored `.env.storage`, then run:

```sh
pnpm test:storage --maxWorkers 4
```

These tests use generated schemas/databases and skip when their URLs are absent.
MongoDB needs a replica set or sharded deployment supporting transactions.

Live provider tests in `tests/live` call real model services and are not part of
`pnpm test` or `pnpm test:integration`. Set `OPENROUTER_API_KEY`, `COHERE_API_KEY`
and `TYPESAFE_API_KEY` in the environment or ignored `.env.live`, then run:

```sh
pnpm test:live --maxWorkers 2
```

Each suite skips when its key is absent. The RAG suite runs once per provider
(OpenRouter free-tier models, Cohere) and retries rate-limited (HTTP 429)
requests with a bounded backoff.

For repeatable local agent execution measurements without a model service, see
[benchmark/README.md](benchmark/README.md). Benchmarks are manual and separate
from correctness tests; compare identical workloads and checkpoint semantics.

## Storage adapter structure

Keep equivalent responsibilities in the same place across libSQL, PostgreSQL and
MongoDB. `database.ts` declares an explicit `Database` interface and `openDatabase()`
for the borrowed connection; `schema.ts` initializes state storage when the backend
factory calls it. `transaction.ts` owns native commit, rollback and connection/session
cleanup, shared by state and vector storage. State-specific error mapping remains
separate so vector operations preserve native errors. Vector-only use must not
initialize state tables or collections. Native fields and synchronous/asynchronous
operations may differ; libSQL also enables foreign keys for connection integrity.

## Public API changes

[api-review.md](docs/api-review.md) records the implemented public surface for comparison
with agreed behavior; code and generated declarations do not override design decisions.
[developer guides](examples/guide/README.md) show supported application flows.
Dated documents under `docs/superpowers/` preserve design history. They do not
authorize restoring APIs removed or superseded by later decisions.

Before changing a public API:

- Record the agreed behavior and its acceptance criteria before implementation.
  State its purpose and the agreed Agent/Controller/Session/plugin boundary. New
  core APIs must supply generic primitives rather than prescribe one plugin's policy.
- Trace both producer and consumer. Check package exports, built declarations,
  hooks, persistence and call sites; an exported type alone does not prove usability.
- Add or update a runnable consumer using public package imports for the changed
  flow. Harness tests cover runtime internals and do not replace this check.
- Update the API reference and affected guides in the same change. Mark conflicting
  historical sections superseded, and report commands actually verified in the PR.

If implementation contradicts an agreed design, report the discrepancy before
changing the design. Do not silently redefine the contract to match existing code.

## Releases

To build and package all public SDK packages locally:

```sh
pnpm build:release
```

Each package's `prepack` deletes its `dist`, then builds its source and includes its license.
The command writes versioned `.tgz` archives to `dist/release/`, resolves
workspace dependencies for distribution, and excludes the private fixture apps.
It does not publish to npm. Regular `pnpm build` keeps output in each package's
own `dist/` directory.

Public packages are versioned and released independently. Update only the
package being released and any dependency that also needs a new version. The
private workspace root's version is not used for publishing. Commit the changes
to `release`, then create a tag using the package's unscoped name and version:

```sh
git push origin release
git tag opentelemetry@0.1.0
git push origin opentelemetry@0.1.0
```

Use the next unpublished version, rather than copying the example version.
Before tagging `openai@x.y.z`, run `pnpm models:update` and commit
`packages/openai/src/profiles.json` if it changed. The command downloads models.dev
and keeps only its `openai` entry; `--source <file>` reads a saved `api.json`
instead. The bundled data is refreshed whenever `@tessar/openai` is released for any
reason, but never release the package only to update model data.
Pushes to `release` and pull requests run CI. Wait for the `release` branch's CI
to succeed before pushing a package tag for that commit. Package tags trigger
`.github/workflows/release.yml`, which checks the latest push CI run for the
exact tagged commit on `release` instead of running the test suite again. A
missing, pending or unsuccessful CI run blocks publication; after CI succeeds,
re-run the failed release workflow without moving the tag.

The release workflow discovers the selected package under
`packages/*/package.json`, `plugins/*/package.json`, `plugins/database/*/package.json` and
`integrations/auth/*/package.json`, validates its version, builds the workspace, and
packs/publishes only that package. Adding a package does not require editing a
publish list. Legacy `v*` tags no longer trigger publication.
Stable tags use npm `latest`; prereleases such as `logger@0.2.0-beta.1` use `next`.
The CLI package `@tessar/cli` remains in `packages/cli` and uses tags such as
`cli@0.1.0`, producing `tessar-cli-0.1.0.tgz`. Its executable remains `tessar`.

Extensions that use the application's Core runtime declare `@tessar/core` as a
required `peerDependency: "workspace:^"`, with `devDependency: "workspace:*"` for
workspace builds/tests. This includes OpenAI, storage backends, OpenTelemetry,
RAG, TypeSafe and server. The standalone logger keeps an optional Core peer so
`PluginManager` can supply the host's Core when loading it into a managed environment.
Use one compatible application Core version; do not bypass incompatible peer
requirements with force/override settings. Peer declarations do not make these
packages independent of Core or guarantee one copy for an incompatible graph.

The globally installed CLI keeps Core as a normal `workspace:^` dependency,
alongside Hono and its Node adapter. The browser client has no runtime/peer
dependencies; its runtime and declaration files must not import backend packages.
Database drivers, backend vector RAG peers and Express integration peers stay
optional and are installed by the developer when selected. Core requires Zod;
Vitest is an optional peer only for `@tessar/core/testing/storage-conformance`.
Do not move test frameworks into regular runtime dependencies.

Versions of other packages do not need to match. For example, OpenTelemetry `0.1.0`
can use Core `0.1.5` through a compatible peer range. pnpm rewrites `workspace:*` to the dependency's own
version when packing; `workspace:^` becomes a compatible range. The workflow
checks the actual archive and rejects unresolved or incorrectly rewritten
dependencies. It also checks npm for an already published target version and
compatible published internal dependencies before attempting publication.

Publish changed dependencies first and wait for their release to succeed before
tagging dependents. Optional peers count: Server and the storage backends peer on
Graph, and the backends on RAG, so those must be on npm before them. Workspace
and Code Mode peer on Sandbox.

For the Core 0.2 release, publish `core@0.2.0` and `client@0.1.3` first; then
`graph@0.2.0`, `rag@0.1.3`, `openai@0.1.9`, `opentelemetry@0.1.5`,
`typesafe@0.1.2`, `logger@0.1.2` and the first `@tessar/sandbox@0.1.0` (manual,
see below); then `server@0.1.4`, `workspace@0.3.0`, the first
`@tessar/code-mode@0.2.0` (manual), `libsql@0.1.7`, `mongodb@0.1.8` and
`postgresql@0.1.7`; and last `cli@0.1.2`, whose scaffolds pin the versions above.
Core and Graph move to 0.2.0 because tool, effect, interruption and graph schemas
are now Zod schemas (`inputSchema` replaces `schema`, `InputDefinition` is gone).
A `^0.1.x` Core peer does not accept 0.2.0, so every extension that peers on Core
is released again with `^0.2.0`. The `auth-*` packages peer only on Server
`^0.1` and need no release.
When releasing multiple versions of the same package, finish the earlier
release first so the `latest` npm tag cannot race backwards.

Push release tags one at a time (`git push origin core@0.2.0`). GitHub creates no
events for a push of more than three tags, so a combined push starts no release
workflow; delete such tags from the remote and push them again individually.

Each package needs npm Trusted Publishing configured for GitHub owner
`tessar-ai`, repository `tessar`, workflow `release.yml`, no environment and
permission to run `npm publish`. The workflow uses OIDC rather than `NPM_TOKEN`.
See [npm's setup instructions](https://docs.npmjs.com/trusted-publishers/).

New packages need an initial authenticated publish before configuring their
package settings: run `pnpm build:release`, then `npm publish
dist/release/<archive>.tgz --access public` while logged in to npm, configure
Trusted Publishing on the new package, and release later versions with tags. OpenTelemetry `0.1.0` has already been published manually and
Trusted Publishing configured. Publish its next version through Actions:

```sh
git tag opentelemetry@0.1.1
git push origin opentelemetry@0.1.1
```

First commit/push the version change to `release` and wait for that exact commit's
CI to pass, as for other packages. Do not push `opentelemetry@0.1.0` to trigger
another publish of the version that was already published manually.

To inspect a release locally without publishing, use PowerShell:

```powershell
$env:RELEASE_TAG = 'opentelemetry@0.1.0'
$plan = node scripts/release.mjs check | ConvertFrom-Json
pnpm build
pnpm --filter $plan.package pack --pack-destination "$PWD/dist/release"
node scripts/release.mjs verify
node scripts/release.mjs registry
```

Each tag publishes one artifact, named with that package and version. A failed
publish can be retried after checking npm; an existing version fails preflight
rather than being silently replaced or republished. Re-running an old tag uses
its original commit, including its workflow. Never move a published release tag.
