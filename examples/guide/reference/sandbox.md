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

Implements [`Sandbox`](#sandbox) with one container, through the Docker Engine API; it needs no Docker CLI. `isolation` is `"container"`, and it always has `files`. Give `root` or `name`, not both.

- With `root` it works on a directory of this machine and ends with your process, also when it crashes. `location` is `"local"`. On Windows `root` is mounted at `/workspace`, so `root` is `/workspace` and `hostRoot` the Windows path.
- With `name` it has files of its own and outlives your process: the same name on the same Docker is the same sandbox, for every process. `location` is `"remote"` and `root` is `/home/user`.

| `DockerSandboxOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `root` | `string` | | The project directory on this machine, mounted read-write. |
| `name` | `string` | | The name of the sandbox, such as the id of a user. At most 256 characters. |
| `setup` | `string` | none | Shell commands run once as root on each Docker to install more than [every sandbox has](../plugins/sandbox.md#what-is-installed), such as `apt-get update && apt-get install -y ffmpeg`. |
| `allowedDomains` | `readonly string[]` | none with `root`, `["*"]` with `name` | Hosts commands may reach through a proxy container; `*.example.com` matches subdomains, `*` [every host on the public internet](../plugins/sandbox.md#open-the-internet-except-some-hosts). `[]` for no network. |
| `deniedDomains` | `readonly string[]` | none | Hosts commands may not reach although `allowedDomains` matches them. |
| `env` | `Readonly<Record<string, string>>` | none | Environment variables of every command; those given to `spawn()` override them. |
| `memoryBytes` | `number` | 1 GiB | Memory limit. |
| `pidsLimit` | `number` | `512` | Most processes the sandbox may run at once. |
| `cpus` | `number` | no limit | Processors the sandbox may use, such as `0.5`. |
| `socketPath` | `string` | `/var/run/docker.sock`, or `//./pipe/docker_engine` on Windows | The Docker Engine socket or named pipe on this machine. |

Only with `root`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `denyRead` | `readonly string[]` | none | Paths under `root` hidden from commands, added to the default list. Fixed when the container is created. |

Only with `name`:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `maxRunning` | `number` | `20` | Most named sandboxes running at once on this Docker, over all processes. |
| `waitMs` | `number` | `60000` | How long a start waits for a place before it rejects with `SandboxCapacity`. |
| `idleMs` | `number \| false` | `300000` | When an unused sandbox stops, at least `10000`. `false` keeps it running. |
| `host` | `string` | none | [Another machine](../plugins/sandbox.md#run-sandboxes-on-another-machine) whose Docker runs the sandbox, instead of `socketPath`. Needs `ca`, `cert` and `key`. |
| `port` | `number` | `2376` | The port of Docker on `host`. |
| `ca` | `string \| Buffer` | none | Certificate of the authority that signed the certificate of `host`, in PEM format. |
| `cert`, `key` | `string \| Buffer` | none | This client's certificate and its private key, in PEM format. |

`close()` on a sandbox with a `name` ends the commands started through this object and leaves the sandbox to its other users.

### stop()

```ts
stop(): Promise<void>
```

Stops a sandbox with a `name` now, for everyone, and keeps its files. The next command starts it again. Resolves when it does not exist too. With `root`, the same as `close()`.

### remove()

```ts
remove(): Promise<void>
```

Closes this object and deletes a sandbox with a `name` with everything in it, also when this object never started it. Other objects with the name then reject with `SandboxUnavailable`; a new one starts over with an empty sandbox. With `root`, the same as `close()`: the directory stays.

## Sandbox

The interface `LocalSandbox` and `DockerSandbox` implement. Implement it yourself for another container engine or a remote service, and check it with [`sandboxConformance()`](#sandboxconformance).

| Name | Type | Description |
| --- | --- | --- |
| `isolation` | `SandboxIsolation` | `"process"`, `"container"` or `"microvm"`. |
| `location` | `SandboxLocation` | `"local"` when commands see the host's project directory, `"remote"` when they have their own filesystem. |
| `root` | `string` | The project directory as commands see it. |
| `hostRoot` | `string` | The same directory on the host. Required when `location` is `"local"`. |
| `files` | [`SandboxFiles`](#sandboxfiles) | The files commands see. Required when `location` is `"remote"`; `DockerSandbox` has it too. |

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

## SandboxFiles

Paths are relative to `root`, or absolute in the sandbox. Links are followed.

| Name | Type | Description |
| --- | --- | --- |
| `stat` | `(path: string) => Promise<SandboxFileInfo \| undefined>` | `path` with links resolved, `type` (`"file"`, `"directory"` or `"other"`), `size` in bytes and `modified` as an ISO time. `undefined` when nothing is there. |
| `read` | `(path: string, range?: { offset: number; length: number }) => Promise<Uint8Array>` | The file, or a range of its bytes. |
| `write` | `(path: string, data: Uint8Array, options?: { create?: boolean }) => Promise<void>` | Replaces the file in one step, creating missing directories. With `create`, an existing file rejects with `EEXIST`. |

A failed operation rejects with the code Node uses, such as `ENOENT`, `EISDIR` or `EACCES`.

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
| `SandboxCapacity` | With a `name`, `maxRunning` sandboxes are in use and none became free within `waitMs`. |
| `SandboxClosed` | A call after `close()`. |

## Related

- [Sandbox guide](../plugins/sandbox.md)
- [Workspace](workspace.md)
- [Code Mode](code-mode.md)
