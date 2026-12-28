---
title: Workspace overview
description: "Let an Agent read and edit files and run commands in a project."
---
# Workspace overview

`@beavory/workspace` gives an agent the tools a coding agent needs in a project directory: `read_file`, `edit_file` and `apply_patch` to work with files, and `exec_command` to run shell commands, with `command_output` and `stop_command` for commands that keep running in the background. `WorkspacePlugin` registers all six on a [Controller](../../docs/controller.md).

Where those tools act is your most important decision. With a [sandbox](../sandbox.md), commands run isolated from the rest of your machine and the file tools stay inside the project. With only a `root` directory, every tool runs on your machine with your operating-system permissions.

## Quickstart

Install the plugin, and the sandbox package if you will use one:

```npm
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
| File tools work on | The sandbox's project directory on the host, or the sandbox's own files when it has a `name` | `root` | `root` |
| File tools confined to the project | Yes, by default | No, by default | No, by default; you may turn it on |
| Use it when | The model writes the commands. This is the normal case. | You trust the model with your user account, or each call is approved | The agent only reads and edits files |

`LocalSandbox` runs on Linux and macOS; on Windows use `DockerSandbox`. [Sandbox](../sandbox.md) explains how each one isolates commands and how to pick.

You own a sandbox you pass as an object. The plugin calls `sandbox.start()` during `controller.initialize()`, so a sandbox that cannot start fails initialization instead of the first command, but it never closes the sandbox. Close it yourself after `controller.dispose()`. This lets one sandbox serve both Workspace and [Code Mode](../code-mode/index.md).

### Give the agent a computer of its own

With `root`, the agent works on your files. With `name`, `DockerSandbox` has files of its own, and all six tools work there: the agent clones, installs and edits in the sandbox and never touches your project.

```ts
import { Agent, Controller } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new DockerSandbox({ name: "repo-checker" });
const agent = new Agent({
  id: "repo-checker",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "Clone the repository you are given, run its tests and report what fails.",
});
const controller = new Controller({ id: "repo-checker", agent, plugins: [new WorkspacePlugin({ sandbox })] });

try {
  await controller.initialize();
  const result = await agent.generate("Check https://github.com/sindresorhus/p-map");
  console.log(result.text);
} finally {
  await controller.dispose();
  await sandbox.close();
}
```

Paths start at `/home/user`. The files and the software the agent installed are still there the next time you open the same `name`. [One sandbox per user](../sandbox.md#one-sandbox-per-user) explains when such a sandbox stops and how to delete it.

Every Session of the Controller works in the one sandbox you pass. For a Controller that serves several users, pass a function instead.

### Give every user their own computer

In a chatbot, one Controller serves everyone. Pass a function, and each user gets a sandbox of their own:

```ts
import { JwtAuth } from "@beavory/auth-jwt";
import { Agent, Controller } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";
import { DockerSandbox } from "@beavory/sandbox";
import { Beavory } from "@beavory/server";
import { WorkspacePlugin } from "@beavory/workspace";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
});
const controller = new Controller({
  id: "chat",
  agent,
  plugins: [new WorkspacePlugin({
    sandbox: ({ scope }) => new DockerSandbox({ name: String(scope.userId), maxRunning: 50 }),
  })],
});

export default new Beavory({
  controllers: [controller],
  server: {
    auth: {
      provider: new JwtAuth({ secret: process.env.JWT_SECRET! }),
      scope: (user) => ({ userId: user.sub }),
    },
  },
});
```

`scope` is the scope of the Session, which the server sets from the signed-in user ([Keep each user's data apart](../../docs/server/auth.md#keep-each-users-data-apart)). In your own code, set it with `controller.createSession({ scope: { userId } })`.

- **Nothing starts until it is needed.** `controller.initialize()` starts no sandbox. The first tool call of a user does, so a chat without tools costs nothing.
- **All chats of a user share one sandbox**, also at the same time.
- **The plugin closes these sandboxes**, once the last Session that used one closes, so return a new object each time. Files stay, because `DockerSandbox` with `name` keeps them.
- **A missing field is an error.** If a Session has no `userId` in its scope, the tool fails and says so. Users never end up together in a sandbox called `undefined`.
- **`reconcile` is not available** for `edit_file` and `apply_patch`, because recovery cannot tell whose sandbox an interrupted write was in.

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

- **File tools ignore the sandbox's `denyRead`.** With `root` they run on the host and can read and edit any file under the root, `.env` included. `denyRead` and the default secret list hide files from commands only. To keep `.env` from the model, turn off `read_file` or deny such paths in a `tool.before` hook, as shown in [Gate tool calls](#gate-tool-calls).
- **`confine` checks the path, then opens it.** A command running at the same time, such as a background command, could swap a directory for a link in between. Treat `confine` as a guard against mistakes, not a hard boundary against a hostile command.
- **Paths are translated for Docker on Windows.** `DockerSandbox` on Windows mounts the project at `/workspace`. The file tools accept both `/workspace/src/a.ts` and the Windows path, and report paths, also in errors, in the `/workspace` form that commands see. Translation happens before the `confine` check, so `/workspace/../x` is still outside the root.

## Configure and approve

Not every Agent needs all six tools, and some calls should not run without a check.

### Choose and rename tools

Every tool is on by default. In `tools`, set a tool to `false` to remove it, set `name` to change the name the model sees, and pass the tool's options:

```ts
import { WorkspacePlugin } from "@beavory/workspace";

const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    apply_patch: false,
    edit_file: { name: "update_file" },
    exec_command: { name: "shell", timeoutMs: 60_000 },
    command_output: { name: "shell_output" },
  },
});
```

- A tool you leave out keeps its name and defaults. An unknown key in `tools` throws `InvalidConfiguration`.
- `exec_command` takes `true` (the defaults), `false` or an options object. Anything else, such as `null`, throws `InvalidConfiguration`.
- `stop_command` and `command_output` take only `name`. They exist only while `exec_command` is on.
- Renaming flows through: the `exec_command` description and the exit message name the renamed output tool. Hooks see the new name in `event.payload.tool.name`.

A renamed tool keeps the types of its default name: see [Types](#types).

The plugin's `configurationId` records the root, the write tools' names, which of them are confined, and the sandbox's isolation and root. Work saved under one setup does not resume under another: an interrupted or suspended run started before you change these fails with `ResumeIncompatible`. Turning off `exec_command` also removes a hook the plugin registers, which has the same effect. Finish or abort pending work before you change the setup.

### Gate tool calls

The plugin does not ask before it acts. Add your own policy with a `tool.before` hook in a [plugin](../plugins-and-hooks/index.md). It sees the tool name and the model's arguments, including the command's `reason`, before the tool runs:

```ts
import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";

class WorkspacePolicyPlugin implements Plugin {
  readonly id = "workspace-policy";

  setup(beavory: PluginContext): void {
    beavory.hook(tool.before, event => {
      const { tool: called, arguments: args } = event.payload;
      const path = String(args.path ?? "").replaceAll("\\", "/");
      if (called.name === "read_file" && /(^|\/)\.env/.test(path))
        return ToolDecision.deny("Environment files are private. Ask the user for the value you need.");
      if (called.name === "exec_command" && /\bgit\s+push\b/.test(String(args.command)))
        return ToolDecision.deny("Do not push. Tell the user the branch is ready.");
    });
  }
}
```

Pass it next to the workspace plugin: `plugins: [new WorkspacePlugin({ sandbox }), new WorkspacePolicyPlugin()]`. A denied call does not run; the model gets your reason as the tool result and the run continues. To pause until a person approves instead, return a suspension from the hook; [Plugins and hooks](../plugins-and-hooks/index.md) shows how.

A hook checks the text the model sent, not what a command does. `cat .env` or a script can still read a file your `read_file` rule blocks. Use the sandbox's `denyRead` for files commands must not read, and the hook for the file tools.

### Use the tools without the plugin

To give an Agent only some tools, register the factories directly. Each takes exactly one of `sandbox` or `root`, with the same defaults as the plugin, and the key in `tools` is the name the model sees:

```ts
import { Agent } from "@beavory/core";
import { createEditFile, createExecCommand, createReadFile } from "@beavory/workspace";

const agent = new Agent({
  id: "workspace-editor",
  model,
  tools: {
    read_file: createReadFile({ sandbox }),
    update_file: createEditFile({ sandbox }),
    exec_command: createExecCommand({ sandbox, timeoutMs: 60_000 }),
  },
});
```

`createReadFile`, `createEditFile` and `createApplyPatch` take `confine`. `createEditFile` takes `reconcileEdit` and `createApplyPatch` takes `reconcilePatch`, the recovery callbacks described next. `createExecCommand` has no background mode: that needs the plugin and a Session. The file factories never start the sandbox, since they only need its host path; `createExecCommand` starts it on the first command, so a broken sandbox surfaces then instead of at startup.

### Types

Importing `@beavory/workspace` declares its six tools in core's `ToolMap` under their default names. A typed Agent, one whose type you take with `typeof agent` (see [Types from your Agent](../../reference/agent.md#types-from-your-agent)), then lists them in its state's `tools`, its `tool.*` events and its tool records, with each tool's output type:

| Tool | Output | Progress |
| --- | --- | --- |
| `read_file` | `{ text: string; nextLine: number \| null }` | none |
| `edit_file` | `string` | none |
| `apply_patch` | `{ paths: string[] }` | none |
| `exec_command` | `{ stdout, stderr, exitCode, truncated }`, or `{ jobId }` in the background | `{ stream, text }` |
| `stop_command` | `{ stopped: string }` | none |
| `command_output` | `{ output, truncated, running, exitCode }` | none |

The declaration applies to the whole program, so every typed Agent lists these tools, whether or not its Controller has the plugin. A tool you rename runs under its new name, but the types know it only by its default name.

## In this section

| Page | What it covers |
| --- | --- |
| [Files](files.md) | Read, edit and create files, and recover an edit that was cut off. |
| [Commands](commands.md) | Run shell commands, also in the background. |

## Related

| Goal | Start here |
| --- | --- |
| Pick and configure a sandbox | [Sandbox](../sandbox.md) |
| Write a policy or approval hook | [Plugins and hooks](../plugins-and-hooks/index.md) |
| Let the model script many tools in one call | [Code Mode](../code-mode/index.md) |
| Run background commands in a conversation | [Sessions](../../docs/sessions/index.md) |
| Persist conversations so recovery can find them | [Storage](../../integrations/storage.md) |
| Serve the agent over HTTP | [Server](../../docs/server/index.md) |

The [`@beavory/workspace` README](../../../../plugins/workspace/README.md) lists every option and default.
