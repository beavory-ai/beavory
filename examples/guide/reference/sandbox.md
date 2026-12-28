---
title: Sandbox
description: The Sandbox and SandboxProvider interfaces, LocalSandbox, DockerSandbox, DockerSandboxes and the conformance suites of @beavory/sandbox.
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

Implements [`Sandbox`](#sandbox) with one long-lived container per sandbox, through the Docker Engine API; it needs no Docker CLI. The container ends with your process, also when it crashes. `isolation` is `"container"`. On Windows `root` is mounted at `/workspace`, so `root` is `/workspace` and `hostRoot` the Windows path.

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

## new DockerSandboxes()

```ts
new DockerSandboxes(options?: DockerSandboxesOptions)
```

Implements [`SandboxProvider`](#sandboxprovider) with one container per name on one Docker Engine, shared by every process that uses it. The sandboxes it returns have `isolation` `"container"`, `location` `"remote"`, `root` `/home/user` and `files`.

| `DockerSandboxesOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `image` | `string` | [built the first time](../plugins/sandbox.md#what-is-installed) | The image of new sandboxes. It needs `sh`. The default has Python, Node.js, git and a C compiler. |
| `setup` | `string` | none | Shell commands run once as root on each Docker to add to the image, such as `apt-get update && apt-get install -y ffmpeg`. |
| `allowedDomains` | `readonly string[]` | `["*"]` | Hosts commands may reach, by default every host on the public internet. `[]` for no network. |
| `deniedDomains` | `readonly string[]` | none | Hosts commands may not reach although `allowedDomains` matches them. |
| `memoryBytes` | `number` | 1 GiB | Memory limit of each sandbox. |
| `pidsLimit` | `number` | `512` | Most processes each sandbox may run at once. |
| `cpus` | `number` | no limit | Processors each sandbox may use, such as `0.5`. |
| `maxRunning` | `number` | `20` | Most sandboxes running at once on this Docker, over all processes. |
| `waitMs` | `number` | `60000` | How long `get()` waits for a place before it rejects with `SandboxCapacity`. |
| `idleMs` | `number \| false` | `300000` | When an unused sandbox stops, at least `10000`. `false` keeps it running. |
| `env` | `Readonly<Record<string, string>>` | none | Environment variables of every command; those given to `spawn()` override them. |
| `socketPath` | `string` | as in `DockerSandbox` | The Docker Engine socket or named pipe on this machine. |
| `host` | `string` | none | [Another machine](../plugins/sandbox.md#run-sandboxes-on-another-machine) whose Docker runs the sandboxes, instead of `socketPath`. Needs `ca`, `cert` and `key`. |
| `port` | `number` | `2376` | The port of Docker on `host`. |
| `ca` | `string \| Buffer` | none | Certificate of the authority that signed the certificate of `host`, in PEM format. |
| `cert`, `key` | `string \| Buffer` | none | This client's certificate and its private key, in PEM format. |

## SandboxProvider

Named sandboxes that outlive the process using them. Implement it for another service, and check it with [`sandboxProviderConformance()`](#sandboxproviderconformance).

### get()

```ts
get(name: string): Promise<Sandbox>
```

The sandbox of this name, created or started again when needed. Everyone asking for a name gets the same one. `close()` on it ends the commands started through it and leaves the sandbox to others. After `remove()`, a sandbox object from before rejects with `SandboxUnavailable`.

### stop()

```ts
stop(name: string): Promise<void>
```

Stops it now, ending its commands and keeping its files. Resolves for an unknown name too.

### remove()

```ts
remove(name: string): Promise<void>
```

Deletes it with everything in it. Resolves for an unknown name too.

### list()

```ts
list(options?: { limit?: number; cursor?: string }): Promise<{ items: SandboxInfo[]; nextCursor?: string }>
```

A page of the sandboxes. `DockerSandboxes` returns 50 by default and at most 200.

| `SandboxInfo` field | Type | Description |
| --- | --- | --- |
| `name` | `string` | The name given to `get()`. |
| `status` | `"running" \| "stopped"` | Whether it runs now. |
| `lastUsedAt` | `string` | When a stopped sandbox was last running, as an ISO time; the current time for a running one. |

## Sandbox

The interface `LocalSandbox` and `DockerSandbox` implement, and what `DockerSandboxes` returns. Implement it yourself for another container engine or a remote service, and check it with [`sandboxConformance()`](#sandboxconformance).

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

## sandboxProviderConformance()

```ts
import { sandboxProviderConformance } from "@beavory/sandbox/testing";

sandboxProviderConformance(name: string, create: () => SandboxProvider | Promise<SandboxProvider>): void
```

Registers the Vitest cases every `SandboxProvider` must pass. Each call of `create` returns a separate client of the same sandboxes.

## Errors

Errors are `BeavorySandboxError`, a [`BeavoryError`](errors.md).

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Bad options, a platform the sandbox cannot run on, or a bad `file` or `cwd`. |
| `SandboxUnavailable` | `start()` failed. |
| `SandboxEngineFailed` | A Docker Engine call failed after the start. |
| `SandboxRestartRequired` | With `DockerSandbox`, a path that must stay hidden appeared or was replaced after the start. Create a new sandbox. |
| `SandboxCapacity` | With `DockerSandboxes`, `maxRunning` sandboxes are in use and none became free within `waitMs`. |
| `SandboxClosed` | A call after `close()`. |

## Related

- [Sandbox guide](../plugins/sandbox.md)
- [Workspace](workspace.md)
- [Code Mode](code-mode.md)
