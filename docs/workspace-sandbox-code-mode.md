# Workspace, Sandbox and Code Mode

Beavory applications can adopt each capability independently. Workspace selects
where tools work. A sandbox supplies an isolated execution environment. Code Mode
runs scripts that compose tools exposed by the application.

| Capability | Responsibilities | Composition |
| --- | --- | --- |
| `@beavory/workspace` | Register tools for reading, editing and running commands in a project. | Takes `{ root }` (host directory, no isolation) or `{ sandbox }` (commands run through `sandbox.spawn`). |
| `@beavory/sandbox` | Provide an execution environment and enforce its filesystem, network and process permissions. | The `Sandbox` interface, `LocalSandbox` (process), `DockerSandbox` (container) and the `sandboxConformance` suite. Applications use a sandbox directly or supply one instance to Workspace and Code Mode; the application owns its lifecycle. |
| `@beavory/code-mode` | Discover allowed tools, expose their signatures to the model and execute model-authored scripts in isolation. | Scripts run in a restricted Node process on the host or in any sandbox; the tools they call can come from the application, MCP or Workspace and run on the host. |

A script that calls `create_event()` uses the calendar tool without a project
workspace. A script that calls `read_file()` gets the result from the Workspace
tool through the same tool boundary. The script runner only needs access to the
exposed functions. The Workspace tool owns access to the project files.

### Using Sandbox with a Beavory agent or tool

- **Whole agent.** Launch the program that creates and runs the Agent inside the
  sandbox. Its loop, in-process tools and child processes run under the same
  restrictions.
- **One tool.** Keep the Agent in the host process. Its tool's `execute()`
  handler launches a program inside the sandbox and returns the result. The
  handler itself runs on the host. To isolate the whole tool implementation,
  put that implementation in the sandboxed program.

Both arrangements use the standalone Sandbox API. The caller selects the
program and owns the sandbox lifecycle. The
[`@beavory/sandbox` README](../packages/sandbox/README.md) describes the levels,
the contract every sandbox keeps and how to write your own.

## Local Workspace

`@beavory/fs` was renamed to `@beavory/workspace`, which exposes
`WorkspacePlugin`, `WorkspaceOptions` and `BeavoryWorkspaceError`. Since 0.3.0 the
constructor takes exactly one of `root` or `sandbox`, with per-tool
configuration in `tools`.

```ts
import { WorkspacePlugin } from "@beavory/workspace";

const workspace = new WorkspacePlugin({
  root: "./project",
  tools: { apply_patch: false },
});
```

The filesystem tools are `read_file`, `edit_file` and `apply_patch`. Their
arguments, results, error codes and cancellation behavior stay the same. Keep
the standalone factories and reconciliation callbacks. The plugin ID is
`workspace`. Keep the tool names and configuration identity used to recover
checkpoints created by `fs`. The file tools are TypeScript on `node:fs`, with
no native addon. Use `workspace@<version>` for release tags.

## Command execution

`exec_command` accepts a `command` string and a required human-readable `reason`.
The command runs in the project root used by the file tools. The reason is
available to policy and approval hooks. On the host the tool uses the shell
default of the machine running Beavory, `%ComSpec%` (with `cmd.exe` as fallback)
on Windows and `/bin/sh` on macOS and Linux; in a sandbox it uses `/bin/sh`
through `sandbox.spawn`. Applications can configure `shell`, `timeoutMs`,
`maxTimeoutMs` and `maxOutputBytes` when creating the tool.

Defaults are 2 minutes, up to 10 when the model asks for more, and a tail of 2,000 lines or 50 KiB of output across
both streams, whichever limit is reached first.

The result contains `stdout`, `stderr`, `exitCode` and `truncated`. A nonzero
exit code is a command result. A command stopped by the timeout
is one too, with `exitCode` 124 and the output so far. A tool
abort rejects with the signal's reason. Cancellation targets the foreground
process tree.
`exec_command` is enabled on `WorkspacePlugin` by default, with or without a
sandbox; `tools.exec_command: false` removes it. On the host the command
inherits only basic host variables (`PATH`, home, locale and temporary
directory); in a sandbox it gets the sandbox's base environment. `env` adds
others. `createExecCommand({ root | sandbox })` also works independently with
`Agent.tools`.

A host process runs with the application's operating-system permissions. Use
`tool.before` to apply application policy and request approval. Through
`WorkspacePlugin`, `background: true` starts a command owned by the Session and
returns a `jobId`; `command_output` returns its output tail and `stop_command`
stops it. Scheduling stays independent of Workspace.

In a sandbox with `location: "remote"`, such as `DockerSandbox` with `name`,
file tools go through `sandbox.files`, so they and commands see the same files.
Paths resolve inside the sandbox by the rules of a POSIX host. Project data
arrives and leaves through commands or `sandbox.files`. A checkout, an uploaded snapshot and a shared
mount have different persistence and synchronization semantics.

## MicroVM isolation

Beavory does not run microVMs itself. When they are needed, they come from a
hosted sandbox service through an adapter that implements `Sandbox`
([TD-009](technical-debt.md#td-009--microvm-sandboxes-through-a-hosted-service)).

## Script execution

Code Mode needs an isolated script runner and a way to invoke the allowed tools
through the existing Beavory execution path. Each invocation must preserve input
validation, policy and traceability. Tools requiring human approval can stay in
the direct tool path until script suspension and resumption have a defined
contract. `tool.before` governs the invocation. The chosen execution environment
enforces what the running code can access.

Tool discovery should provide the signatures relevant to the task. A script can
combine results and return a concise summary. Measure model round trips and
context size on dependent tool calls and compare them with the existing tool
loop. The `@beavory/code-mode` package implements this as a `codemode` tool.
Each script runs in a permission-restricted `node` process that exchanges JSON
lines with the host over stdin and stdout: on the host by default, or in any
`Sandbox` passed as `sandbox` (the one Workspace uses, a container, later a
microVM or a remote sandbox). Inner tools run on the host, so credentials never
enter the sandbox. Inner calls do not pass through `tool.before`; tools that
need approval are listed in its `requireApproval` option. See the
[`@beavory/code-mode` README](../plugins/code-mode/README.md).

## References

- [gVisor OCI runtime and filesystem bundle](https://gvisor.dev/docs/user_guide/quick_start/oci/)
- [E2B TypeScript SDK](https://github.com/e2b-dev/E2B/tree/main/packages/js-sdk)
- [E2B template builds](https://e2b.dev/resources/introducing-build-system-2-0)
- [Mastra filesystem and mounts](https://mastra.ai/docs/sandbox/filesystem)
- [Mastra sandboxes](https://mastra.ai/docs/sandbox/overview)
- [Strands Box](https://strandsagents.com/docs/user-guide/box/how-box-works/)
- [Strands Shell](https://strandsagents.com/docs/user-guide/shell/how-it-works/)
- [Mastra Code Mode](https://mastra.ai/docs/agents/code-mode)
- [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode/)
