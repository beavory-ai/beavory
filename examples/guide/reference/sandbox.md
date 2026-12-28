---
title: Sandbox
description: The Sandbox interface, LocalSandbox, DockerSandbox and the conformance suite of @beavory/sandbox.
---

# Sandbox

`@beavory/sandbox` runs the commands of [Workspace](workspace.md) and [Code Mode](code-mode.md) away from the host. This page lists the API; [Sandbox](../plugins/sandbox.md) in the plugin guides explains how to choose one and what each protects.

## Usage example

```ts
import { DockerSandbox } from "@beavory/sandbox";

const sandbox = new DockerSandbox({ root: process.cwd(), allowedDomains: ["registry.npmjs.org"] });
await sandbox.start();
const child = await sandbox.spawn("sh", { args: ["-c", "npm test"] });
await child.stdin.close();
const { exitCode } = await child.exited;
await sandbox.close();
```

You own the sandbox: plugins start it but never close it, so one instance can be shared.

## new LocalSandbox()

```ts
new LocalSandbox(options: LocalSandboxOptions)
```

Implements [`Sandbox`](#sandbox) with the operating system's sandbox: bubblewrap on Linux, `sandbox-exec` on macOS (not tested in CI). `isolation` is `"process"`. It throws `InvalidConfiguration` on Windows and on Linux without usable bubblewrap.

| `LocalSandboxOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `root` (required) | `string` | | The project directory. Commands may write only here and in the sandbox's own temporary directory. |
| `allowedDomains` | `readonly string[]` | none, so no network | Hosts commands may reach through the sandbox's HTTP proxy; `*.example.com` matches subdomains, `*` [every host on the public internet](../plugins/sandbox.md#open-the-internet-except-some-hosts). |
| `deniedDomains` | `readonly string[]` | none | Hosts commands may not reach although `allowedDomains` matches them. Needs `allowedDomains`. |
| `denyRead` | `readonly string[]` | none | Files and directories hidden from commands, added to the default list. Relative paths start at `root`. |
| `writableCaches` | `boolean` | `false` | Lets commands write the package caches in your home directory, where they can plant code the host runs later. |

## new DockerSandbox()

```ts
new DockerSandbox(options: DockerSandboxOptions)
```

Implements [`Sandbox`](#sandbox) with one long-lived container per sandbox, through the Docker Engine API; it needs no Docker CLI. `isolation` is `"container"`. On Windows `root` is mounted at `/workspace`, so `root` is `/workspace` and `hostRoot` the Windows path.

| `DockerSandboxOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `root` (required) | `string` | | The project directory on the host, mounted read-write. |
| `image` | `string` | `"node:24-slim"` | The container image. It needs `sh`; Code Mode also needs `node`. |
| `allowedDomains` | `readonly string[]` | none, so no network | Hosts commands may reach through a proxy container; `*.example.com` matches subdomains, `*` [every host on the public internet](../plugins/sandbox.md#open-the-internet-except-some-hosts). |
| `deniedDomains` | `readonly string[]` | none | Hosts commands may not reach although `allowedDomains` matches them. Needs `allowedDomains`. |
| `denyRead` | `readonly string[]` | none | Paths under `root` hidden from commands, added to the default list. Fixed when the container is created. |
| `memoryBytes` | `number` | 1 GiB | Container memory limit. |
| `pidsLimit` | `number` | `512` | Most processes the container may run at once. |
| `socketPath` | `string` | `/var/run/docker.sock`, or `//./pipe/docker_engine` on Windows | The Docker Engine socket or named pipe. |

## Sandbox

The interface both classes implement. Implement it yourself for another container engine or a remote service, and check it with [`sandboxConformance()`](#sandboxconformance).

| Name | Type | Description |
| --- | --- | --- |
| `isolation` | `SandboxIsolation` | `"process"`, `"container"` or `"microvm"`. |
| `location` | `SandboxLocation` | `"local"` when commands see the host's project directory, `"remote"` when they have their own filesystem. |
| `root` | `string` | The project directory as commands see it. |
| `hostRoot` | `string` | The same directory on the host. Required when `location` is `"local"`. |
| `files` | `SandboxFiles` | `read(path): Promise<Uint8Array>` and `write(path, data): Promise<void>`. Required when `location` is `"remote"`. |

### start()

```ts
start(): Promise<void>
```

Prepares the sandbox. Idempotent; concurrent calls share one start. Rejects with `SandboxUnavailable` when it cannot run, such as a Docker Engine that does not answer.

### spawn()

```ts
spawn(file: string, options?: SandboxSpawnOptions): Promise<SandboxProcess>
```

Starts a program, found through the sandbox's PATH. Calls `start()` if needed. A program that is not found exits with 127.

| `SandboxSpawnOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `args` | `readonly string[]` | none | Arguments of the program. |
| `cwd` | `string` | `root` | Where it starts: relative to `root`, or absolute inside it. |
| `env` | `Readonly<Record<string, string>>` | none | Added to the sandbox's base environment, overriding names it shares. |

A `file` that is empty or starts with `-`, or a `cwd` that is outside `root` or not an existing directory, rejects with `InvalidConfiguration`.

### close()

```ts
close(): Promise<void>
```

Kills running commands and releases what the sandbox holds. Idempotent. Afterwards `start()`, `spawn()` and `files` reject with `SandboxClosed`.

## SandboxProcess

What `spawn()` resolves to.

| Name | Type | Description |
| --- | --- | --- |
| `stdin` | `WritableStream<Uint8Array>` | Input of the process. |
| `stdout`, `stderr` | `ReadableStream<Uint8Array>` | Output of the process. |
| `exited` | `Promise<SandboxExit>` | `{ exitCode: number \| null, signal: string \| null }`. A process killed by a signal reports `exitCode` 128 plus the signal number and `signal: null`. |

### kill()

```ts
kill(): Promise<void>
```

Stops the process and every process it started, and resolves once they are gone. Rejects when it cannot tell (`DockerSandbox`: `SandboxEngineFailed`).

## sandboxConformance()

```ts
import { sandboxConformance } from "@beavory/sandbox/testing";

sandboxConformance(name: string, create: SandboxFactory, options?: SandboxConformanceOptions): void
type SandboxFactory = (options: { root: string; denyRead: string[]; allowedDomains: string[]; deniedDomains: string[] }) => Sandbox | Promise<Sandbox>
```

Registers the Vitest cases every `Sandbox` must pass. `create` receives a fresh project directory, the paths to deny, and the hosts to allow and to refuse. `vitest` is an optional peer dependency.

| `SandboxConformanceOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `allowedDomains` | `boolean` | `true` | `false` skips the `allowedDomains` and `deniedDomains` cases, for a sandbox without an allow-list. |
| `hostName` | `string` | `"localhost"` | How a command inside the sandbox names the host machine. |

## Errors

Errors are `BeavorySandboxError`, a [`BeavoryError`](errors.md).

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Bad options, a platform the sandbox cannot run on, or a bad `file` or `cwd`. |
| `SandboxUnavailable` | `start()` failed. |
| `SandboxEngineFailed` | A Docker Engine call failed after the start. |
| `SandboxRestartRequired` | With `DockerSandbox`, a path that must stay hidden appeared or was replaced after the start. Create a new sandbox. |
| `SandboxClosed` | A call after `close()`. |

## Related

- [Sandbox guide](../plugins/sandbox.md)
- [Workspace](workspace.md)
- [Code Mode](code-mode.md)
