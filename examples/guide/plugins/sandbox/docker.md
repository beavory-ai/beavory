---
title: DockerSandbox
description: "Run commands in a container."
---

# DockerSandbox

`DockerSandbox` works wherever Docker runs, including Windows, and gives the commands their own file system.

## How DockerSandbox isolates commands

`DockerSandbox` creates one long-lived container for the sandbox and runs each command as an `exec` in it. It talks to the Docker Engine API over its socket (`/var/run/docker.sock`, or the named pipe `//./pipe/docker_engine` on Windows), so it needs neither the Docker CLI nor an SDK.

```ts
import { DockerSandbox } from "@beavory/sandbox";

const sandbox = new DockerSandbox({
  root: process.cwd(),
  image: "node:24-slim",          // the default; the image needs sh, and node for Code Mode
  memoryBytes: 2 * 1024 ** 3,     // default 1 GiB
  pidsLimit: 1024,                // default 512 processes
});
```

- **Only the project is mounted.** The project directory is bind-mounted read-write. Your home directory and the rest of the host are not in the container at all.
- **Paths.** On Linux and macOS the project is mounted at the same path as on the host. On Windows it is mounted at `/workspace`: `sandbox.root` is `/workspace` and `sandbox.hostRoot` is the Windows path. Workspace's file tools translate between the two forms.
- **User.** On Linux commands run as your user and group, so files they create in the project stay yours, with `HOME=/tmp` because your user ID usually has no home in the image. Commands use the image's environment plus `env`.
- **Limits.** Memory and process count are capped, and `no-new-privileges` is set. There is no CPU limit.
- **Images.** `start()` pulls a missing image without registry credentials. Pull private images yourself before you start the sandbox.

Starting a container takes longer than a `LocalSandbox` command, but it happens once per sandbox; each later command is a fast `exec`.

Some behavior to plan for:

- If Docker stops the container (Docker Desktop restarted, say), the next `spawn()` starts it again once and retries. If that fails, `spawn()` rejects with `SandboxEngineFailed`: close the sandbox and create a new one. With `allowedDomains`, the proxy container is not restarted, so restart the sandbox after Docker restarts. With dockerd's `live-restore`, processes survive a daemon restart but their connections do not: running commands then report an exit (`exitCode: null`) and `kill()` resolves while they may still run, so restart the sandbox after a daemon restart too.
- `kill()` ends the command's process group and every process that inherited its marker variable, and resolves once its kill script found nothing left and Docker reports the command gone, or the container itself is gone. It tries 3 times, waiting up to 4 seconds each and pausing 500 ms between attempts so a short engine hiccup does not use them all; if it still cannot confirm that, it rejects with `SandboxEngineFailed`. A process that leaves the group and also scrubs its environment survives until `close()`.
- Docker stops relaying an exec's output about two seconds after its main process exits, so output that background children write after that may be cut off.
