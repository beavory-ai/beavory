---
title: Sandbox
description: Pick a sandbox for Workspace commands and Code Mode scripts, LocalSandbox, DockerSandbox or your own, with @tessar/sandbox.
---

# Sandbox

A sandbox runs the commands an agent starts away from the rest of your machine. [Workspace tools](workspace-tools.md) run `exec_command` through it, and [Code Mode](code-mode.md) runs its scripts in it. Inside a sandbox a command can read and write the project directory, has no network unless you allow hosts, and cannot read your credentials.

## Pick a sandbox

| You run on | Use | Isolation |
| --- | --- | --- |
| Linux, or macOS | `LocalSandbox` | Operating-system sandbox around each process: bubblewrap on Linux (install it if missing), `sandbox-exec` on macOS. |
| Any OS with Docker, including Windows | `DockerSandbox` | One container per sandbox; only the project directory is mounted. |
| Another engine, a remote runner, an in-house service | Your own class implementing `Sandbox` | Whatever you build, checked with the conformance suite. |
| A machine where you trust the model with your user account | No sandbox: `new WorkspacePlugin({ root })` | None. Commands run with your operating-system permissions. |

`LocalSandbox` has no Windows implementation: on Windows use `DockerSandbox`, or run your application in WSL and use `LocalSandbox` there. Its macOS profile is not tested in CI, so check it on a Mac before you rely on it.

## Quickstart

Install the package:

```sh
npm install @tessar/sandbox
```

Save this as `sandbox.ts` and run `node sandbox.ts` on Linux:

```ts
import { LocalSandbox } from "@tessar/sandbox";

const sandbox = new LocalSandbox({ root: process.cwd() });
try {
  const child = await sandbox.spawn("sh", { args: ["-c", "ls && touch /etc/blocked"] });
  await child.stdin.close();
  console.log(await new Response(child.stdout).text());
  console.log(await new Response(child.stderr).text());
  console.log(await child.exited); // { exitCode: 1, signal: null }
} finally {
  await sandbox.close();
}
```

`ls` lists the project, and `touch` fails because nothing outside the project is writable. On Windows, swap in `new DockerSandbox({ root: process.cwd() })`; the rest of the code stays the same.

What to know:

- The constructor throws `InvalidConfiguration` when the sandbox cannot work on this machine, for example `LocalSandbox` on Windows. It never falls back to a weaker mode.
- `spawn()` starts the sandbox on first use. `DockerSandbox` pulls its image (`node:24-slim` by default) and creates the container then.
- Always `close()` the sandbox. It kills running commands and removes what the sandbox created; files written in the project stay.

## Use it with Workspace and Code Mode

Pass the same instance to each plugin. The Controller starts it once, during `initialize()`:

```ts
import { Agent, Controller } from "@tessar/core";
import { CodeModePlugin } from "@tessar/code-mode";
import { DockerSandbox } from "@tessar/sandbox";
import { WorkspacePlugin } from "@tessar/workspace";

const sandbox = new DockerSandbox({ root: process.cwd() });
const agent = new Agent({ id: "assistant", model });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents, createEvent] }, sandbox }),
  ],
});
try {
  await controller.initialize(); // starts the sandbox once
  // ...
} finally {
  await controller.dispose();
  await sandbox.close();
}
```

- You own the sandbox. Plugins start it but never close it, so close it after the Controller.
- A sandbox that cannot start (Docker not running, image not found) fails `controller.initialize()` with `SandboxUnavailable`, not the first command.
- For one sandbox per user or per conversation, create one per Controller and close each yourself.

## Allow network access to some hosts

Commands have no network by default. List the hosts they may reach:

```ts
const sandbox = new LocalSandbox({
  root: process.cwd(),
  allowedDomains: ["registry.npmjs.org", "*.github.com"],
});
```

Traffic goes through an HTTP proxy that the sandbox sets in `HTTP_PROXY` and `HTTPS_PROXY`. `*.github.com` matches subdomains. `DockerSandbox` takes the same option.

## Keep secrets out of reach

Commands cannot read common credential paths (`~/.ssh`, `~/.aws`, `~/.npmrc` and others) or any `.env*` file at the top of the project. Hide more with `denyRead`; relative paths start at the project root:

```ts
const sandbox = new LocalSandbox({
  root: process.cwd(),
  denyRead: ["secrets", "~/.config/my-cli"],
});
```

- `denyRead` applies to commands only. Workspace's file tools run on the host and can read any file in the project, `.env` included. Turn off `read_file` or check paths in `tool.before` if the model must not see such files.
- `DockerSandbox` hides denied paths when the container starts. If a new `.env*` file appears later, even one the agent wrote, every later command fails with `SandboxRestartRequired` and you must build a new sandbox, plugins and Controller. Create the `.env*` files you need before starting, or use `LocalSandbox`, which rechecks denied paths for every command.

## Clean up after a crash

`close()` removes everything `DockerSandbox` created. If your process crashes or is stopped before `close()`, its containers and network stay behind. They carry the `tessar.sandbox` label:

```sh
docker rm -f $(docker ps -aq --filter label=tessar.sandbox)
docker network rm $(docker network ls -q --filter label=tessar.sandbox)
```

This also removes the sandboxes of applications that are still running.

## Write your own sandbox

Implement the `Sandbox` interface for anything Tessar does not ship:

```ts
import type { Sandbox, SandboxProcess, SandboxSpawnOptions } from "@tessar/sandbox";

export class MySandbox implements Sandbox {
  readonly isolation = "container";
  readonly location = "local";
  readonly root: string;     // the project directory as commands see it
  readonly hostRoot: string; // the same directory on the host

  constructor(options: { root: string; denyRead?: readonly string[] }) {
    this.root = options.root;
    this.hostRoot = options.root;
  }

  async start(): Promise<void> {
    // Prepare the runner. Concurrent calls must share one start.
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    // Start `file` with options.args, options.cwd and options.env in your runner
    // and return its stdin, stdout, stderr, an `exited` promise and kill().
    throw new Error(`Not implemented: ${file} ${options.args?.join(" ") ?? ""}`);
  }

  async close(): Promise<void> {
    // Kill running commands and release everything the sandbox holds.
  }
}
```

Then check it against the same suite the built-in sandboxes pass. Save this as `my-sandbox.test.ts` and run it with Vitest:

```ts
import { sandboxConformance } from "@tessar/sandbox/testing";
import { MySandbox } from "./my-sandbox.js";

sandboxConformance("MySandbox", ({ root, denyRead }) => new MySandbox({ root, denyRead }));
```

- Workspace accepts only `location: "local"` sandboxes, because its file tools work on the project directory on the host. Code Mode needs only `spawn`, with `node` on the sandbox's PATH and two-way stdio.
- Throw `InvalidConfiguration` from the constructor when your sandbox cannot keep the contract on this machine.

## Next

| Goal | Start here |
| --- | --- |
| Give an agent file and shell tools | [Workspace tools](workspace-tools.md) |
| Run Code Mode scripts in the sandbox | [Code Mode](code-mode.md#run-scripts-in-a-sandbox) |
| Ask a person before a command runs | [Plugins and hooks](plugins-and-hooks.md#ask-a-person-before-a-tool-runs) |

The [`@tessar/sandbox` README](../../../packages/sandbox/README.md) has the full API: every option of each sandbox, what every sandbox guarantees, the `Sandbox` interface, error codes and what the conformance suite checks.
