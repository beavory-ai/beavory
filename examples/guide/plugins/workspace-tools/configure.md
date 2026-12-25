---
title: Configure and approve
description: "Choose the tools, rename them, and check a call before it runs."
---

# Configure and approve

Not every Agent needs all six tools, and some calls should not run without a check.

## Choose and rename tools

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

## Gate tool calls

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

## Use the tools without the plugin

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

## Types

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
