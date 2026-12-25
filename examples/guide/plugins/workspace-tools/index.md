---
title: Workspace overview
description: "Let an Agent read and edit files and run commands in a project."
---

# Workspace overview

`@beavory/workspace` gives an agent the tools a coding agent needs in a project directory: `read_file`, `edit_file` and `apply_patch` to work with files, and `exec_command` to run shell commands, with `command_output` and `stop_command` for commands that keep running in the background. `WorkspacePlugin` registers all six on a [Controller](../../docs/controller/index.md).

Where those tools act is your most important decision. With a [sandbox](../sandbox/index.md), commands run isolated from the rest of your machine and the file tools stay inside the project. With only a `root` directory, every tool runs on your machine with your operating-system permissions.

## Quickstart

Install the plugin, and the sandbox package if you will use one:

```sh
npm install @beavory/workspace @beavory/sandbox
```

Save this as `workspace.ts`. A scripted model makes the calls a real model would make, so it runs on any operating system without an API key:

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Controller, type JsonObject } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { WorkspacePlugin } from "@beavory/workspace";

// A fresh project directory for the agent to work in.
const root = mkdtempSync(join(tmpdir(), "workspace-demo-"));

// The scripted model makes the calls a real model would make.
const call = (name: string, input: JsonObject) => ({ toolCalls: [{ name, input }] });
const model = new MockModel([
  call("apply_patch", {
    patch: [
      "*** Begin Patch",
      "*** Add File: hello.mjs",
      "+console.log(\"Hello from the workspace\");",
      "*** End Patch",
    ].join("\n"),
  }),
  call("exec_command", { command: "node hello.mjs", reason: "Check that the new script runs" }),
  { text: "I created hello.mjs and ran it." },
]);

const agent = new Agent({ id: "workspace-editor", model });
const controller = new Controller({
  id: "workspace-demo",
  agent,
  plugins: [new WorkspacePlugin({ root })],
});

try {
  await controller.initialize();
  const result = await agent.generate("Create hello.mjs that prints a greeting, then run it.");
  if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
  for (const message of result.messages)
    if (message.role === "tool") console.log(JSON.stringify(message.content[0]));
} finally {
  await controller.dispose();
}
```

Run `node workspace.ts`. It prints the two tool results the model received:

```text
{"type":"data","data":{"paths":["hello.mjs"]}}
{"type":"data","data":{"stdout":"Hello from the workspace\n","stderr":"","truncated":false,"exitCode":0}}
```

What happened:

1. `controller.initialize()` ran the plugin's `setup()`, which registered `apply_patch`, `edit_file`, `read_file`, `exec_command`, `stop_command` and `command_output`. The model sees all six in every request.
2. The model called `apply_patch`. The tool checked the patch, created `hello.mjs` in the project directory and returned the paths it wrote.
3. The model called `exec_command`. The command ran on the host, from the project directory, and the tool waited for it to exit before returning its output and exit code.
4. The model answered with text and the run ended.

This example uses `{ root }`, so the command ran with your permissions. That is safe here only because the script is fixed. With a real model, pass a sandbox, as the next section explains.

## When to use a sandbox

`WorkspacePlugin` takes exactly one of `sandbox` or `root`. Passing both or neither throws `InvalidConfiguration`.

```ts
import { LocalSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new LocalSandbox({ root: process.cwd() });
const workspace = new WorkspacePlugin({ sandbox });
```

| | `{ sandbox }` | `{ root }` | `{ root }` with `exec_command: false` |
| --- | --- | --- | --- |
| Commands run | Inside the sandbox, from its root | On the host, from `root`, with your permissions | Not available |
| Commands reach | The project, allowed hosts, nothing secret | Anything your user can: every file, the network, your credentials | |
| File tools work on | The sandbox's project directory on the host | `root` | `root` |
| File tools confined to the project | Yes, by default | No, by default | No, by default; you may turn it on |
| Use it when | The model writes the commands. This is the normal case. | You trust the model with your user account, or each call is approved | The agent only reads and edits files |

`LocalSandbox` runs on Linux and macOS; on Windows use `DockerSandbox`. [Sandbox](../sandbox/index.md) explains how each one isolates commands and how to pick.

You own the sandbox. The plugin calls `sandbox.start()` during `controller.initialize()`, so a sandbox that cannot start fails initialization instead of the first command, but it never closes the sandbox. Close it yourself after `controller.dispose()`. This lets one sandbox serve both Workspace and [Code Mode](../code-mode/index.md).

## Where the tools can reach

File tools take paths from the model. Relative paths start at the project root. Absolute paths and backslashes are accepted, and backslashes become `/`.

Each file tool has a `confine` setting. When it is on, the tool resolves the path, including `..`, symbolic links and Windows junctions, and rejects anything that ends up outside the root with `InvalidPath`. The default follows the setup:

- **With a sandbox, `confine` is on.** Commands are contained, so file tools are too. Otherwise the model could ask `read_file` for a file the sandbox hides from commands.
- **With `{ root }`, `confine` is off.** An unsandboxed `exec_command` can already open any file your user can, so confining the file tools would suggest a boundary that does not exist. For the same reason the plugin refuses a confined file tool beside `exec_command` without a sandbox: you must turn off `exec_command` first.

```ts
import { WorkspacePlugin } from "@beavory/workspace";

// Read and edit only inside the project, with no shell at all.
const filesOnly = new WorkspacePlugin({
  root: process.cwd(),
  tools: {
    exec_command: false,
    read_file: { confine: true },
    edit_file: { confine: true },
    apply_patch: { confine: true },
  },
});
```

`confine` is set per tool, so with a sandbox you can let the agent read reference files elsewhere while it still writes only inside the project: `tools: { read_file: { confine: false } }`.

Keep in mind:

- **File tools ignore the sandbox's `denyRead`.** They run on the host and can read and edit any file under the root, `.env` included. `denyRead` and the default secret list hide files from commands only. To keep `.env` from the model, turn off `read_file` or deny such paths in a `tool.before` hook, as shown in [Gate tool calls](configure.md#gate-tool-calls).
- **`confine` checks the path, then opens it.** A command running at the same time, such as a background command, could swap a directory for a link in between. Treat `confine` as a guard against mistakes, not a hard boundary against a hostile command.
- **Paths are translated for Docker on Windows.** `DockerSandbox` on Windows mounts the project at `/workspace`. The file tools accept both `/workspace/src/a.ts` and the Windows path, and report paths, also in errors, in the `/workspace` form that commands see. Translation happens before the `confine` check, so `/workspace/../x` is still outside the root.

## In this section

| Page | What it covers |
| --- | --- |
| [Files](files.md) | Read, edit, create and move files. |
| [Commands](commands.md) | Run shell commands, also in the background. |
| [Configure and approve](configure.md) | Choose the tools, rename them, and check a call before it runs. |
| [Recover an edit](recovery.md) | Find out what happened when the process stopped during a write. |

## Related

| Goal | Start here |
| --- | --- |
| Pick and configure a sandbox | [Sandbox](../sandbox/index.md) |
| Write a policy or approval hook | [Plugins and hooks](../plugins-and-hooks/index.md) |
| Let the model script many tools in one call | [Code Mode](../code-mode/index.md) |
| Run background commands in a conversation | [Sessions](../../docs/sessions/index.md) |
| Persist conversations so recovery can find them | [Storage](../../integrations/storage.md) |
| Serve the agent over HTTP | [Server](../../docs/server/index.md) |

The [`@beavory/workspace` README](../../../../plugins/workspace/README.md) lists every option and default.
