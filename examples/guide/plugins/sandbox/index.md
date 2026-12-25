---
title: Sandbox overview
description: "Run the commands of an Agent away from the rest of your machine."
---

# Sandbox overview

A sandbox runs the commands an agent starts away from the rest of your machine. When a model writes shell commands or scripts, it can make mistakes, and the text it reads (a web page, an issue, a file) can tell it to do things you did not ask for. A sandbox limits what such a command can reach: it can read and write the project directory, it has no network unless you allow hosts, and it cannot read your credentials.

`@beavory/sandbox` defines the `Sandbox` interface and ships two implementations: `LocalSandbox`, which wraps each process in the operating system's own sandbox, and `DockerSandbox`, which runs commands in a container. [Workspace tools](../workspace-tools/index.md) run `exec_command` through a sandbox, and [Code Mode](../code-mode/index.md) runs its scripts in one. Neither plugin knows which kind you passed, so changing the isolation level is a one-line change.

## Quickstart

Install the package:

```sh
npm install @beavory/sandbox
```

Save this as `sandbox.ts` and run `node sandbox.ts` on Linux:

```ts
import { LocalSandbox } from "@beavory/sandbox";

const sandbox = new LocalSandbox({ root: process.cwd() });
try {
  const child = await sandbox.spawn("sh", { args: ["-c", "ls && touch /etc/blocked"] });
  await child.stdin.close();
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  console.log(stdout); // the files in the project directory
  console.log(stderr); // touch reports that /etc is read-only
  console.log(exit);   // { exitCode: 1, signal: null }
} finally {
  await sandbox.close();
}
```

What happens when it runs:

1. The constructor checks the platform. On Linux it finds `bwrap` (bubblewrap) and runs a probe to make sure it can create user namespaces. If anything is missing, it throws `InvalidConfiguration` at once. It never falls back to running without isolation.
2. `spawn()` starts the sandbox on first use: it creates the sandbox's private temporary directory. Then it starts `sh` inside a new bubblewrap namespace, in the project directory.
3. `ls` lists the project, because the project is mounted read-write. `touch /etc/blocked` fails, because the rest of the filesystem is mounted read-only. `sh -c` stops at the first failure and exits with 1.
4. `close()` kills anything still running and removes the temporary directory. Files written in the project stay.

`spawn()` returns a `SandboxProcess` with web streams for `stdin`, `stdout` and `stderr`, an `exited` promise and a `kill()` method. Close `stdin` when the command reads no input, and read `stdout` and `stderr` together: a command that fills one pipe while you wait on the other stops until you read it.

On Windows, replace `new LocalSandbox(...)` with `new DockerSandbox({ root: process.cwd() })` and start Docker Desktop. The rest of the code stays the same.

## When to use a sandbox

Use a sandbox whenever the model decides which commands run. Skip it only when you would run the model's commands yourself without reading them.

| You run on | Use | What separates commands from your machine |
| --- | --- | --- |
| Linux | `LocalSandbox` | bubblewrap: a read-only view of the host, a private network namespace, hidden credential paths. Install `bubblewrap` if `bwrap` is missing. |
| macOS | `LocalSandbox` | `sandbox-exec` with a profile that denies writes outside the project and all network. Not tested in CI, and not a boundary against hostile commands (see [LocalSandbox](local.md)). |
| Any OS with Docker, including Windows | `DockerSandbox` | One container per sandbox. Only the project directory is mounted; the rest of the host is out of reach. |
| Another engine, a remote runner, an in-house service | Your own class implementing `Sandbox` | Whatever you build, checked with the conformance suite. |
| A machine where you trust the model with your user account | No sandbox: `new WorkspacePlugin({ root })`, `new CodeModePlugin({ tools })` | Nothing. Commands run with your operating-system permissions. |

There is no "no isolation" sandbox class: leave the sandbox out. `LocalSandbox` has no Windows implementation. On Windows use `DockerSandbox`, or run your application inside WSL and use `LocalSandbox` there.

## Choosing a sandbox

| | `LocalSandbox` | `DockerSandbox` | No sandbox |
| --- | --- | --- | --- |
| Runs on | Linux, macOS | Any OS with Docker Engine | Any OS |
| Rest of the host | Readable, not writable | Not visible | Readable and writable |
| Your home directory | Readable except denied paths | Not visible | Fully accessible |
| Network | Allowed hosts through a proxy | Allowed hosts through a proxy container | Unrestricted |
| New `.env*` after start | Hidden from the next command | `SandboxRestartRequired` | Readable |
| Start cost | Small, per command | One container per sandbox, plus an image pull the first time | None |
| Left behind after a crash | Temporary directories, only if Node was killed by a signal | Labeled containers and networks | Nothing |

## In this section

| Page | What it covers |
| --- | --- |
| [LocalSandbox](local.md) | Isolate each command with the operating system's own sandbox. |
| [DockerSandbox](docker.md) | Run commands in a container. |
| [Start, use and close](lifecycle.md) | Start a sandbox once, share it and close it. |
| [Network and secrets](access.md) | Allow some hosts, and keep credentials and git settings out of reach. |
| [Sandbox errors](errors.md) | What a sandbox throws, and what to do. |
| [Write your own](custom.md) | Use another isolation technology behind the same interface. |

## Related

| Goal | Start here |
| --- | --- |
| Give an agent file and shell tools | [Workspace tools](../workspace-tools/index.md) |
| Run model-written scripts that call your tools | [Code Mode](../code-mode/index.md) |
| Ask a person before a command runs | [Plugins and hooks](../plugins-and-hooks/index.md) |
| Every option, guarantee and error code | [`@beavory/sandbox` README](../../../../packages/sandbox/README.md) |
