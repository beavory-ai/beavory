# Repository Guidelines

## Product Direction

Every design must help answer one question: "Another framework can already do this, so why would I use Beavory?" If Beavory only follows the others, it is a fork of them.

- Start from a problem that developers have, not from another framework's feature list. Look first at the cases others handle badly, leave to the developer or cannot handle at all.
- Solve it in Beavory's own way. Study other frameworks to learn the problem and the limits of their answers, not to copy their API or architecture. "X does it this way" is not a reason.
- A spec for a new capability or a public API states which problem it solves and for whom, how others handle it today and where that falls short, and what Beavory does better. If the last answer is missing, rethink the design or leave it out.
- Some basics must simply exist, such as streaming, tools and provider adapters. Keep them small and conventional, say that they are basics, and spend the effort where Beavory differs.
- Do not be different for its own sake. A difference must make something possible, safer or simpler for the developer.
- Claim an advantage in the docs only when a test, a benchmark or a checked comparison shows it.
- This section guides decisions on work that is already wanted. It is not a request to look for new features.

## Project Structure & Module Organization

Beavory is a TypeScript ESM monorepo for building CLI agents and application integrations. Keep its core minimal; additional capabilities belong in plugins.

- `packages/core/src/`: Agent, Controller, Session, loop, hooks, messages and state contracts.
- `packages/core/src/plugins/node/`: the Node-only `@beavory/core/plugin` entry for plugin discovery, loading and npm management. Keep runtime imports from this entry out of the main Core SDK.
- `playground/`: the private web page of `beavory dev`; its build goes into `@beavory/cli` and it is never published.
- `packages/{openai,opentelemetry}/src/`: provider adapters and tracing.
- `plugins/<name>/`: standalone plugin packages such as `plugins/logger/`, published as `@beavory/<name>`.
- `packages/{libsql,postgresql,mongodb}/`: storage backends, passed to the option `storage`; they are not plugins.
- Tests live in each package's `test/` directory. `tests/integration/` contains cross-package and process tests.
- `integrations/auth/<provider>/`: independent authentication packages published as `@beavory/auth-<provider>`; tests live in each package's `test/` directory.
- `tests/fixtures/apps/{cli,headless}/`: private applications exercised by integration tests.
- `examples/guide/`: public developer guides. Build output goes into ignored `dist/` directories.

## Build, Test, and Development Commands

Use Node.js >=24.22.1 and pnpm 11.5.3 from the repository root.

- `pnpm install --frozen-lockfile`: install the workspace using its committed lockfile.
- `pnpm typecheck`: check source and test types without emitting files.
- `pnpm build`: compile all workspace packages and fixture applications.
- `pnpm test --maxWorkers 4`: run package tests with Vitest.
- `pnpm test:integration --maxWorkers 4`: run integration tests after building.
- `pnpm check:boundaries`: enforce core dependency boundaries and detect runtime import cycles.
- `pnpm format`: format every tracked TypeScript file; `pnpm format --check` lists unformatted files and writes nothing.
- `pnpm test:storage --maxWorkers 4`: exercise configured PostgreSQL and MongoDB backends.

## Coding Style & Naming Conventions

Use strict TypeScript, explicit type imports and `.js` extensions in relative imports. Prefer two-space indentation, double quotes and semicolons; run `pnpm format` before committing. It applies VS Code's built-in TypeScript formatter (the same as Alt+Shift+F and the workspace's format-on-save), so code written by hand and by agents is formatted alike. No lint command is configured. Use PascalCase for classes, camelCase for functions and kebab-case filenames. Keep provider and storage implementations outside core. Fixture applications should use public package exports.

### Consistent Implementation Patterns

- Code with the same responsibility across packages must follow the same structure, naming, type declarations and lifecycle boundaries. Read the equivalent implementations before adding or changing one; do not introduce another pattern for the same job.
- Storage `database.ts` modules use an explicit `Database` interface and an `openDatabase()` function. They receive developer-owned connections; schema initialization belongs in `schema.ts` and is invoked by the backend factory.
- Native transaction lifecycle belongs in each backend's `transaction.ts` and is reused by state and vector storage. Keep state-specific error mapping separate from native transaction errors.
- Use platform differences to justify different fields, operations or asynchronous I/O, not unrelated differences in organization. Do not force SQL and document databases into a shared abstraction.
- When an existing pattern must change, check and update equivalent callers, tests and documentation together. Record any necessary backend exception and its reason.
- Beavory ships only some implementations of each pluggable capability and cannot cover every need. Define a small public interface first and make the built-in implementations implement it, so developers can write their own (for example `LogTransport` in the logger and `AuthProvider` in the server). Where implementations must behave the same, ship a public conformance suite like core's `storageConformance`. Document which parts Beavory provides and which are left to the developer.
- Preserve explicit runtime ownership: registering `agents` on Beavory must not create Controllers or Sessions. A Controller owns one Agent; delegation/subagents remain developer/plugin behavior. Server and client layers expose the registered runtime APIs without inventing orchestration.
- Equivalent operations (Agent, Session and Graph; core, server and client) take the same inputs, return the same shapes and fail the same way. When one side changes, change the others in the same commit, and pin the pair with a type or parity test. Record a deliberate difference and its reason in the docs.

### Constants

- Use named constants for configuration defaults and behavioral limits, even when used once: hostname, port, timeout, retry count, batch size, concurrency and buffer/page limits. Defaults must have one clear place to change.
- Extract repeated values that represent the same meaning. Equal literals with different meanings do not need a shared constant.
- Use constants for typo-prone runtime identifiers and protocol values: error codes, event names, execution phases, provider/protocol IDs, HTTP status codes, route parameter names, MIME types, storage/index names and fixed configuration filenames. Reuse an existing constant before introducing another.
- Keep constants local to the file when only that file needs them. Share within the package only when multiple files need the same value; do not create a large constants module by default.
- Do not share constants across packages or add a cross-package dependency just to reuse them. Each package owns its values.
- Use descriptive UPPER_SNAKE_CASE names, with `as const` objects for related values when useful. Keep `index.ts` limited to intentional public API exports; internal constants are not public API by default.
- Do not extract every string or number. Single-use prose, ordinary object keys, type literals and obvious structural values such as zero or one can stay inline unless they encode a configurable default, behavioral limit or protocol meaning above.
- Before finishing a change, check new and touched literals against these rules without waiting for a separate audit or reminder. Update affected examples and documentation when a default or protocol value changes; tests should still independently assert the expected behavior.

## Performance

- Correct but wasteful is a defect. A change to the execution loop, commits or a storage backend records the commits, transactions, rows and bytes per turn before and after, for a plain and a one-tool turn. This is a working rule, not a CI gate.
- Optimize in this order: remove work nobody needs, do it once instead of repeatedly, write only what changed, then make what remains cheaper. Engine or database settings come last and never replace the first three.
- Ask what each commit protects. Keep it only if a crash without it loses data, repeats a paid model call or a tool's effect, or reports something as stored that is not. Otherwise its state goes with the next commit.
- Cost must follow the change, not the length of the conversation. Pin it with tests that count commits, rows and bytes, not wall time.
- Never trade a guarantee for speed: crash recovery, tools that do not run twice and atomic commits stay.
- Measure other frameworks to find waste and to learn what users pay, not to copy their design. Beavory solves problems in its own way, above all the cases others cannot handle. When a number is worse than theirs, first say what Beavory guarantees for that cost, then remove the part that buys nothing.

## Testing Guidelines

Name Vitest tests `*.test.ts` and place them beside other tests in the relevant test directory. Add focused regression coverage for behavioral fixes. No numeric coverage threshold is configured. Database tests skip when their URLs are absent; skipped tests do not verify a backend.

## Commit & Pull Request Guidelines

Follow existing Conventional Commit patterns: `feat(plugin): ...`, `fix(ci): ...`, or `chore(release): ...`. Keep commits focused. PRs should explain the problem, resulting behavior, API or persistence changes and commands actually verified; link related issues when applicable. Update developer guides for public API changes.

## Security & Configuration

Keep credentials in ignored environment files. Storage tests read `BEAVORY_TEST_POSTGRES_URL` and `BEAVORY_TEST_MONGODB_URL`, optionally from `.env.storage`; MongoDB requires transaction support through a replica set or sharded deployment. Never commit credentials, database files or generated output. Public packages have independent versions and package-specific release tags; see `CONTRIBUTING.md` for publication steps.
