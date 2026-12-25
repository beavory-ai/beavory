---
title: Write your own
description: "Use another isolation technology behind the same interface."
---

# Write your own

Your company may already have a way to run untrusted code. Wrap it once, and Workspace and Code Mode can use it.

## Implement the interface

Implement the `Sandbox` interface for anything Beavory does not ship. Declare how strong the isolation is and whether commands see the host's project directory:

```ts
import type { Sandbox, SandboxProcess, SandboxSpawnOptions } from "@beavory/sandbox";

export class MySandbox implements Sandbox {
  readonly isolation = "container";
  readonly location = "local";
  readonly root: string;     // the project directory as commands see it
  readonly hostRoot: string; // the same directory on the host

  constructor(options: { root: string; denyRead?: readonly string[]; allowedDomains?: readonly string[] }) {
    this.root = options.root;
    this.hostRoot = options.root;
  }

  async start(): Promise<void> {
    // Prepare the runner. Concurrent calls must share one start.
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    // After close(), reject with SandboxClosed before any other check. Start `file` with
    // options.args, in options.cwd (default: root; relative to root or absolute inside it,
    // inside it also once links are followed, and a directory commands can enter, else
    // reject with InvalidConfiguration, as for a `file` starting with -), with the sandbox's
    // base environment plus options.env. A missing program exits 127. Return its stdin,
    // stdout, stderr, an `exited` promise and kill(), which must stop the whole process
    // tree and reject when it cannot confirm that.
    throw new Error(`Not implemented: ${file} ${options.args?.join(" ") ?? ""}`);
  }

  async close(): Promise<void> {
    // Kill running commands and release everything the sandbox holds. A second call
    // resolves too; start() and spawn() afterwards reject with SandboxClosed.
  }
}
```

A sandbox with `location: "remote"` has its own filesystem instead of `hostRoot` and must provide `files` with `read(path)` and `write(path, data)`. Workspace accepts only `location: "local"` sandboxes, because its file tools work on the project directory on the host. Code Mode needs only `spawn`, with `node` on the sandbox's `PATH` and two-way stdio. Throw `InvalidConfiguration` from the constructor when your sandbox cannot keep the contract on this machine.

Then run the same conformance suite the built-in sandboxes pass. Save this as `my-sandbox.test.ts` and run it with Vitest:

```ts
import { sandboxConformance } from "@beavory/sandbox/testing";
import { MySandbox } from "./my-sandbox.js";

sandboxConformance("MySandbox", ({ root, denyRead, allowedDomains }) => new MySandbox({ root, denyRead, allowedDomains }));
```

The suite gives your factory a fresh project directory, the paths to deny and the hosts to allow (an empty list except in the `allowedDomains` case), then checks that commands start in the root and report output and exit codes, run in a `cwd` inside the root (also through a link to a directory inside it) while one outside, missing or reached through a link leading out of the root is rejected with `InvalidConfiguration`, exit with 127 for a missing program while a name starting with `-` is rejected with `InvalidConfiguration`, add `env` to a base environment that keeps `PATH`, have two-way stdin, keep files in the temporary directory between commands, write nothing outside the root, have no network, reach a host listed in `allowedDomains` through the proxy but not another host, cannot read `.env` or denied paths (including a `.env.local` created after start, where rejecting with `SandboxRestartRequired` also passes), die with their whole tree on `kill()`, and report signals as 128 plus the signal number, and cannot write `.git/hooks`, `.git/config` or `.git/info` or rename `.git` while the rest of `.git` stays writable. It also checks that concurrent `start()` calls share one start, and that `close()` kills a running command within 5 seconds, can be called twice and makes `start()`, `spawn()` (even with a bad `cwd` or program name) and, for a remote sandbox, `files` reject with `SandboxClosed`. Every probe needs `sh`, and the `cwd` check also `mkdir` and `ln`. A check that needs a tool the sandbox lacks, such as `curl` or `node` for the network probes, fails instead of passing untested.

A third argument adjusts the suite. Pass `{ allowedDomains: false }` for a sandbox without allow-listing, which skips that case. The suite serves the allowed host from your machine, so pass `hostName` when commands inside the sandbox name your machine by something other than `localhost`: `DockerSandbox` passes `{ hostName: "host.docker.internal" }`. Each case allows 120 seconds, so your `start()` can pull an image.
