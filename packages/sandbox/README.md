# @beavory/sandbox

Sandboxes for the commands Beavory agents run. The package defines the `Sandbox`
interface, ships `LocalSandbox` and `DockerSandbox`, and provides a conformance
suite for sandboxes you write yourself. Workspace and Code Mode run every
process through whichever sandbox you give them, so switching level is one line.

Install with `npm install @beavory/sandbox`. It needs Node.js 24.22.1 or newer
and has no runtime dependencies besides `@beavory/core`.

```ts
import { DockerSandbox } from "@beavory/sandbox";

const sandbox = new DockerSandbox({ root: "/path/to/project", allowedDomains: ["registry.npmjs.org"] });
await sandbox.start();
const child = await sandbox.spawn("sh", { args: ["-c", "npm test"] });
await child.stdin.close();
console.log(await new Response(child.stdout).text(), await child.exited);
await sandbox.close();
```

## Levels

Each sandbox declares `isolation` (how strongly it separates commands from the
host) and `location` (whether commands see the host's project directory).

| Level | Class | `isolation` | `location` | Runs on |
| --- | --- | --- | --- | --- |
| none | no sandbox: `new WorkspacePlugin({ root })`, `new CodeModePlugin({ tools })` | - | - | any OS; commands run with your operating-system permissions |
| process | `LocalSandbox` | `"process"` | `"local"` | Linux (bubblewrap), macOS (`sandbox-exec`, untested) |
| container | `DockerSandbox` | `"container"` | `"local"` | any OS with a running Docker Engine (Docker Desktop on Windows and macOS) |
| container | `DockerSandboxes`, one per name | `"container"` | `"remote"` | any OS with a running Docker Engine |
| microVM | not yet ([TD-009](../../docs/technical-debt.md#td-009--linux-microvm-sandbox)) | `"microvm"` | | Linux with KVM |

There is no sandbox class for "no isolation": leave the sandbox out instead.
`LocalSandbox` has no Windows implementation; on Windows use `DockerSandbox`, or
run your application inside WSL and use `LocalSandbox` there.

## What Beavory provides and what you provide

| Beavory provides | You provide |
| --- | --- |
| The `Sandbox` interface and its contract | Sandboxes Beavory does not ship (other container engines, remote services, in-house runners) |
| `LocalSandbox` (process level) and `DockerSandbox` (container level) | Images with the tools your commands need |
| `DockerSandboxes`: named sandboxes on one Docker Engine, with limits and automatic stop | Sandboxes on several machines or in a cloud (implement `SandboxProvider`), and disk limits |
| The conformance suites, `sandboxConformance` and `sandboxProviderConformance` | Which name each user gets, and closing the sandboxes you construct |
| Workspace and Code Mode support for any conforming sandbox | Access control and policy (`tool.before`, approvals) |

## Lifecycle

Constructors check options and the platform and throw `InvalidConfiguration`
when the sandbox cannot work here (for example `LocalSandbox` on Windows).
`start()` prepares the sandbox (`DockerSandbox` checks the engine, pulls the
image if missing and creates the container); it is idempotent, and concurrent
calls share one start. `spawn()` calls `start()` if needed. Workspace and Code
Mode await `start()` in their plugin setup, so problems surface at
`controller.initialize()`.

You own the sandbox. Plugins start it but never close it, so one instance can be
shared. `close()` kills running commands and releases everything the sandbox
holds (the proxy, the container); `start()` and `spawn()` after `close()` reject
with `SandboxClosed`. Files written under `root` stay on the host; no process
and nothing private to the sandbox (container, temporary files, proxy)
survives `close()`.

```ts
import { Controller } from "@beavory/core";
import { CodeModePlugin } from "@beavory/code-mode";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";

const sandbox = new DockerSandbox({ root: process.cwd() });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents] }, sandbox }),
  ],
});
await controller.initialize(); // starts the sandbox once
// ...
await controller.dispose();
await sandbox.close();
```

See the [Workspace](../../plugins/workspace/README.md) and
[Code Mode](../../plugins/code-mode/README.md) READMEs for how each plugin uses
the sandbox.

## What every sandbox guarantees

- Commands start in `root`, or in `cwd` (relative to `root`, or absolute inside
  it; `spawn` rejects with `InvalidConfiguration` one outside `root`, also
  through a link, as commands would resolve it, and one that is not an
  existing directory commands can enter, such as one under a directory they
  may not read), and can read and write it; a file a command writes there
  appears at the same relative path on the host. Nothing is written to
  the host outside `root`, except, for `LocalSandbox`, its own temporary
  directory (removed by `close()`) and, only with `writableCaches: true`, the
  package caches in your home directory.
- The temporary directory (`$TMPDIR`, else `/tmp`) keeps files between
  commands of the same sandbox until `close()`.
- No network, except to the hosts in `allowedDomains` through an HTTP proxy
  (`HTTP_PROXY` and `HTTPS_PROXY` are set for commands). Each entry is a host
  name or an IP address, matched without case; a leading `*.`
  (`*.example.com`) matches subdomains of a name but not the name itself.
  Entries are normalised the way the proxy sees a request's host: names are
  lowercased, a Unicode name becomes its punycode form (`bücher.de` matches as
  `xn--bcher-kva.de`), and IPv6 is bracketed (`::1` is `[::1]`). Labels hold
  letters, digits, `-` and `_`, and do not start or end with `-`; an IPv4
  address must be a dotted quad (`127.0.0.1`). Anything else throws
  `InvalidConfiguration` naming the entry's index (`sandbox.allowedDomains[2]`):
  `*.`, a URL or a port, a `*.` before an IP address, more than 253
  characters, and entries the proxy would read as another host. A name must
  read back as written, as given or as its Unicode form, compared in Unicode
  NFC (a decomposed `ü` counts as the composed one), so `%`
  (`ex%61mple.com`), whitespace, dropped characters such as a soft hyphen, and
  mapped ones such as fullwidth letters (`ｅxample.com`), ideographic dots
  (`example。com`) or ligatures (`ﬁle.com`) are rejected, while valid
  internationalised names, including ones with a zero-width joiner or
  non-joiner, are kept. IPv4 shorthand (`0`, `127.1`, `0x7f.0.0.1`,
  `010.0.0.1`) is rejected too, and IPv6 must be a valid address.
- `allowedDomains: ["*"]` opens the public internet, and `deniedDomains` closes
  hosts again (it always wins; without `allowedDomains` it throws
  `InvalidConfiguration`). `*` leaves out this machine, private networks
  and cloud metadata, checked on the address a name resolves to; list such a
  host beside `*` to reach it. A deny list does not stop a leak: any other host
  can receive your code, so prefer listing hosts for a sensitive project.
- Denied paths are unreadable: the default list `~/.ssh`, `~/.aws`, `~/.gnupg`,
  `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.npmrc`, `~/.netrc`,
  `~/.config/gh`, `~/.git-credentials`, every `.env*` entry at the top of
  `root`, and your `denyRead` (relative paths start at `root`).
- `spawn` resolves `file` through the sandbox's own PATH and runs it with the
  sandbox's base environment plus `env`, which adds to and overrides the base
  but never replaces it. A program not on that PATH exits with 127, as in a
  shell. The built-in sandboxes start it through `/bin/sh -c 'exec "$@"'`, so
  the shell adds `PWD` (bash also `SHLVL`), dash drops `env` names that are not
  shell identifiers (such as `A-B`), and a `file` that starts with `-` (which
  `exec` would read as an option) is rejected with `InvalidConfiguration`.
- A process killed by a signal reports `exitCode` 128 + the signal number and
  `signal: null`, as shells do (`kill()` gives 137).
- `kill()` stops the process and everything it started, then resolves. When
  it cannot confirm that, it rejects (`DockerSandbox`: `SandboxEngineFailed`).
- `close()` is idempotent; afterwards `start()` and `spawn()` reject with
  `SandboxClosed`, before any other check.
- Git metadata the host runs code from stays as it is: when `root/.git` is a
  directory, its `hooks`, `config` and `info` are read-only and `.git` itself
  cannot be renamed or removed (the rest of `.git` stays writable, so `git
  commit` works); when `root/.git` is a file (a worktree or submodule), that
  file is read-only. Otherwise a command could plant a hook or a
  `core.fsmonitor` command that your own git runs later, outside the sandbox.
  Limits: `LocalSandbox` protects what exists when each command starts,
  `DockerSandbox` what exists when the container is created, so a repository
  a command creates (`git init`) is unprotected until the next command, or
  for `DockerSandbox` until you create a new sandbox. Only `.git` at the top of
  `root` is covered, not nested repositories or `.git/modules`; a `hooks`,
  `config` or `info` that is a link is protected at its target, but the link
  itself can be replaced; and a git directory outside `root` is protected
  only by the sandbox's usual rules (read-only for `LocalSandbox`, not mounted
  for `DockerSandbox`).

`denyRead` applies to commands. Workspace's file tools run on the host and are
bounded by their `confine` option (the root), not by `denyRead`; see
[Paths and `confine`](../../plugins/workspace/README.md#paths-and-confine).

## LocalSandbox

```ts
new LocalSandbox({ root, allowedDomains?, deniedDomains?, denyRead?, writableCaches? })
```

| Option | Default | Meaning |
| --- | --- | --- |
| `root` | required | The project directory. Commands may write only here and in the sandbox's own temporary directory. |
| `allowedDomains` | none (no network) | Hosts commands may reach through the sandbox's HTTP proxy; `*` is every public host. |
| `deniedDomains` | none | Hosts commands may not reach although `allowedDomains` matches them. |
| `denyRead` | none | Paths hidden from commands, added to the defaults. |
| `writableCaches` | `false` | `true` lets commands write the package caches in your home directory, where they can plant code the host runs later. By default commands get their own caches in the sandbox's temporary directory and the home directory stays read-only. |

`LocalSandbox` runs each command under the operating system's sandbox. The rest
of the host filesystem stays readable but not writable, apart from `root` and the
sandbox's temporary directory (and the host's package caches with
`writableCaches: true`), and the denied paths, which are unreadable. On Linux it
looks for `bwrap` in `/usr/bin`, `/bin` and `/usr/local/bin` first, then in the
host's PATH, skipping relative entries and directories inside `root`, the
temporary directory or a writable cache, so a command cannot plant its own launcher; the
constructor also checks that bubblewrap can create user namespaces. On macOS it
always uses `/usr/bin/sandbox-exec`. Commands get only `PATH`, `HOME`, `USER`, `LOGNAME`,
`SHELL`, `LANG`, `LC_ALL`, `TERM` and `TMPDIR` from the host, plus `env`.
Denied paths are recomputed for every command, so files created later are
hidden too.

- **Temporary directory.** `start()` creates a private directory (mode 0700)
  in the host's temporary directory, and `close()` removes it. On Linux every
  command of the sandbox sees it as `/tmp` and at the host's temporary
  directory path (so `TMPDIR` keeps working); other sandboxes' directories and
  host sockets there stay out of sight. Files in it last until `close()`. On
  macOS `TMPDIR` points at it, and `/tmp` stays the host's, read-only. The
  macOS profile allows reading every path that is not denied, so commands of
  other sandboxes can read this directory there (but not write it); keep
  secrets out of it on macOS.
- **Package caches.** By default each command's environment points the
  package managers' caches into `.caches` in the sandbox's temporary
  directory: `npm_config_cache`, `XDG_CACHE_HOME`, `XDG_DATA_HOME` (the pnpm
  store), `PIP_CACHE_DIR`, `GOCACHE`, `GOMODCACHE` and `COREPACK_HOME`. So
  `npm install` and similar tools work, their caches last until `close()`,
  and nothing is written to your home directory. `env` overrides them.
  `CARGO_HOME` is left alone, since it also holds cargo's configuration and
  installed programs: point it into the temporary directory yourself if cargo
  must download crates. Each sandbox starts with empty caches, so the first
  install downloads everything (through `allowedDomains`).
- **`writableCaches: true`.** Instead of the variables above, those of
  `~/.npm`, `~/.cache`, `~/.local/share/pnpm/store`, `~/.cargo/registry`
  and `~/go/pkg` that exist are writable (missing ones are not created);
  denied paths inside them stay hidden, and `~/.local/share/pnpm` itself,
  usually on your PATH, stays read-only. This shares your caches but lets a
  command plant code that the host runs later, outside the sandbox: Corepack
  runs pnpm and Yarn from `~/.cache/node/corepack`, `npx` runs packages from
  `~/.npm/_npx`, Go reuses `~/.cache/go-build`. For those tools it comes
  close to giving up the sandbox; enable it only for commands you trust.
- **Host sockets.** On Linux each command gets an empty, private `/run`
  (also `/var/run`) and `/mnt/wsl`, so the host's sockets there are out of
  reach, including those a daemon creates while the command runs: ssh-agent,
  gpg-agent, D-Bus, Wayland, container engines, systemd, snapd, polkit,
  systemd-resolved (which would resolve names for a command that has no
  network), WSL interop (so commands cannot start Windows programs) and Docker
  Desktop's WSL sockets. A few entries are put back read-only when they exist:
  the `resolv.conf` files `/etc/resolv.conf` may link to (under
  `/run/systemd/resolve`, `/run/resolvconf`, `/run/NetworkManager` and
  `/mnt/wsl`), and NixOS's `/run/current-system` and `/run/wrappers`, as
  links or, for a directory, only if it holds no socket when the command
  starts. `/mnt/wslg` is hidden too, and so is the target of a
  `/run/docker.sock` link outside `/run`. Unix sockets elsewhere under your
  home directory stay reachable unless they are denied (`~/.docker`, which
  holds Docker Desktop's socket, is in the default list); add their paths to
  `denyRead`.

The macOS profile is not tested in CI, nor are its temporary directory, the
cache variables and the `writableCaches` rules; check it on a Mac before relying on it.

**The macOS profile is not a security boundary against a hostile command.** It
starts from `(allow default)` and denies only file writes, denied paths and
network. Everything else stays allowed, including launchd and Mach services: a
command can ask other processes on your Mac to act for it outside the sandbox
(`open`, `osascript` or `launchctl` start programs that run unsandboxed), and
name lookups through mDNSResponder still work, so DNS queries can leak data
even without network. Use it to contain mistakes, not attacks; for commands
that may be hostile, use `DockerSandbox`.

## DockerSandbox

```ts
new DockerSandbox({ root, image?, allowedDomains?, deniedDomains?, denyRead?, memoryBytes?, pidsLimit?, socketPath? })
```

| Option | Default | Meaning |
| --- | --- | --- |
| `root` | required | The project directory on the host, bind-mounted read-write into the container. |
| `image` | `node:24-slim` | The container image. It needs `sh`; Code Mode also needs `node`. |
| `allowedDomains` | none (no network) | Hosts commands may reach through a proxy container; `*` is every public host. |
| `deniedDomains` | none | Hosts commands may not reach although `allowedDomains` matches them. |
| `denyRead` | none | Paths under `root` hidden from commands, added to the defaults. |
| `memoryBytes` | 1 GiB | Container memory limit. |
| `pidsLimit` | 512 | Most processes the container may run at once. |
| `socketPath` | `/var/run/docker.sock`, or `//./pipe/docker_engine` on Windows | The Docker Engine socket or named pipe. |

There is no CPU limit. `DockerSandbox` talks to the Docker Engine HTTP API
directly; it needs neither the Docker CLI nor an SDK.

- **One container per sandbox.** `start()` creates one long-lived container;
  each `spawn` is an exec in it, and `close()` removes the container (and the
  proxy and network, if any). Only `root` is mounted, so the rest of the host,
  including your home directory, is out of reach. Commands use the image's
  environment plus `env`. On Linux they run as your user and group, so files
  they create stay yours, with `HOME=/tmp` (your uid is usually not in the
  image, whose home directory it could not write); `env` can override it.
- **Paths.** On Linux and macOS `root` is mounted at the same path. On Windows
  it is mounted at `/workspace`: `sandbox.root` is `/workspace` and
  `sandbox.hostRoot` the Windows path. `spawn` resolves a `cwd` inside the
  container, where links commands created point, so it runs one short exec
  before the command when you pass `cwd`.
- **Network.** With no `allowedDomains` the container has no network at all.
  Otherwise it joins an internal network whose only exit is a proxy sidecar
  container running the same domain filter (a proxy on the host cannot be
  reached from an internal network on Docker Desktop). The sidecar always uses
  `node:24-slim`. `host.docker.internal` names the host, if you allow it.
- **Denied paths are fixed at start.** Denied files under `root` are hidden
  when the container is created. If a denied path appears later (a new `.env`,
  say), or a hidden one is replaced, `spawn` rejects with
  `SandboxRestartRequired`; close the sandbox and create a new one. The
  model's own commands and file tools trigger this too (`cp .env.example .env`,
  or Workspace's `apply_patch` and `edit_file` writing any top-level `.env*`
  file), and every later `spawn` fails. Because plugins hold the instance and
  `close()` is final, a new sandbox means new Workspace and Code Mode plugins
  and a new Controller. Create the `.env*` files you need before `start()`, or
  use `LocalSandbox`, which recomputes denied paths for every command.
- **Images.** `start()` pulls a missing image. Pulls send no registry
  credentials, so pull private images yourself first.
- **Limits of `kill()`.** `kill()` ends the command's process group and every
  process that inherited its marker variable, and resolves only once its kill
  script found nothing left and Docker reports the command gone (or the
  container itself is gone). It tries 3 times, waiting up to 4 seconds each
  and pausing 500 ms between attempts (so a short engine hiccup does not use
  them all), then rejects with `SandboxEngineFailed`. A process that leaves the group and
  scrubs or hides its environment survives until `close()`.
- **Docker restarts.** If Docker stops the container (Docker Desktop
  restarted, say), the next `spawn` starts it once and retries. If that start
  fails, `spawn` rejects with `SandboxEngineFailed`; restart the sandbox. The
  proxy container for `allowedDomains` is not started again, so with allowed
  domains restart the sandbox after Docker restarts. With `live-restore`,
  processes survive a dockerd restart but their connections do not: running
  commands then report an exit (`exitCode: null`) and `kill()` resolves while
  they may still run, so restart the sandbox after a dockerd restart too.
- **Leftovers after a crash.** `close()` removes everything; an application
  that crashes or is stopped (Ctrl+C) before `close()` ends its containers and
  their commands, but leaves them stopped, with their network. Every one carries the `beavory.sandbox` label, so remove
  them with:

  ```sh
  docker rm -f $(docker ps -aq --filter label=beavory.sandbox)
  docker network rm $(docker network ls -q --filter label=beavory.sandbox)
  ```

  This removes the sandboxes of every running application too.
- **Late output.** Output that background children write after the main process
  exits may be cut off: Docker stops relaying an exec's output about two
  seconds after its main process exits.

If the engine cannot be reached or the image cannot be pulled, `start()` (and so
`controller.initialize()`) rejects with `SandboxUnavailable` naming the socket.
A failing engine call after start rejects with `SandboxEngineFailed`.

## DockerSandboxes

```ts
const sandboxes = new DockerSandboxes({ setup?, allowedDomains?, deniedDomains?, memoryBytes?, pidsLimit?, cpus?, maxRunning?, waitMs?, idleMs?, env?, socketPath?, host?, port?, ca?, cert?, key? });
const sandbox = await sandboxes.get("user-42"); // also stop(name), remove(name) and list({ limit?, cursor? })
```

One container per name on one Docker Engine, for servers with many users. Any
process that reaches the engine gets the same sandbox for a name. Docker is the
only record of them, so servers need no state or coordination.

| Option | Default | Meaning |
| --- | --- | --- |
| `cpus` | no limit | Processors each sandbox may use. |
| `maxRunning` | 20 | Most sandboxes running at once on this engine. When full, `get()` stops the one unused longest. |
| `waitMs` | 60 s | How long `get()` waits while all are in use, before it rejects with `SandboxCapacity`. |
| `idleMs` | 5 min | An unused sandbox stops after this, keeping its files; at least 10 s. `false` keeps it running. |
| `setup` | none | Shell commands run once as root on each engine, to install more than the Python, Node.js, git and C compiler every sandbox has. The image keeps their text. |
| `allowedDomains` | `["*"]` | Hosts commands may reach: the public internet, never private networks. `[]` for no network. |
| `env` | none | Environment variables of every command. Commands can read them, so keep secrets out. |
| `host`, `port`, `ca`, `cert`, `key` | this machine | Docker on another machine, over TLS with a client certificate (port 2376 by default). The [guide](../../examples/guide/plugins/sandbox.md#run-sandboxes-on-another-machine) sets one up. |

The other options are those of `DockerSandbox`.

- **Image.** Built on the engine when it is first needed (a minute or two, about
  1 GB), and again for each new `setup`. Old versions stay until you delete them
  (`docker rmi`, repository `beavory-sandbox`).
- **Signs of life.** While a command or file operation runs, the process using
  the sandbox tells it so at least every 10 seconds. A sandbox that hears nothing
  for `idleMs` stops itself, so a crashed server leaves nothing running.
- **Users.** Commands run as uid 1000 in `/home/user`; only root in the
  container reaches the sandbox's own bookkeeping.
- **Network.** With `allowedDomains`, each running sandbox has its own internal
  network whose only exit is a proxy container, shared by the sandboxes with the
  same rules. Sandboxes cannot reach each other. Changed rules apply at the next
  `get()`; a sandbox created without network cannot get one and must be removed.
- **Limits.** Servers that start sandboxes at the same moment can pass
  `maxRunning` by one each. Disk use is not limited. Containers carry the
  `beavory.machine` label.

## Errors

Errors are `BeavorySandboxError` (a `BeavoryError`) with these codes:

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Bad options, or a platform the sandbox cannot run on (`LocalSandbox` on Windows, Linux without usable bubblewrap). Thrown by the constructor; `spawn` rejects with it for a `cwd` outside `root` (also through a link) or not an existing directory commands can enter, a `file` that is empty or starts with `-`, and (`LocalSandbox` on Linux) an `env` value containing a NUL byte. |
| `SandboxUnavailable` | `start()` failed: Docker Engine unreachable or not ready, image pull failed, proxy did not start. |
| `SandboxEngineFailed` | A Docker Engine call failed after the sandbox started, or `DockerSandbox` `kill()` could not end the command. |
| `SandboxRestartRequired` | `DockerSandbox`: a denied path appeared or was replaced after start. |
| `SandboxCapacity` | `DockerSandboxes`: `maxRunning` sandboxes are in use and none became free within `waitMs`. |
| `SandboxClosed` | `start()` or `spawn()` after `close()` (before any other check). |

## Write your own sandbox

Implement `Sandbox` for anything Beavory does not ship: another container engine,
a remote service, an in-house runner.

```ts
interface Sandbox {
  readonly isolation: "process" | "container" | "microvm";
  readonly location: "local" | "remote";
  readonly root: string;          // the project directory as commands see it
  readonly hostRoot?: string;     // the same directory on the host; required when local
  readonly files?: SandboxFiles;  // stat, read and write; required when remote
  start(): Promise<void>;         // idempotent; concurrent calls share one start
  // cwd inside root (links followed) and a directory commands can enter, file not starting with -, else InvalidConfiguration; a missing program exits 127
  spawn(file: string, options?: { args?: readonly string[]; cwd?: string; env?: Readonly<Record<string, string>> }): Promise<SandboxProcess>;
  close(): Promise<void>;         // idempotent; later start(), spawn() and files reject SandboxClosed
}

interface SandboxProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<{ exitCode: number | null; signal: string | null }>;
  kill(): Promise<void>; // stops the whole process tree; rejects when it cannot confirm that
}
```

The types are exported from `@beavory/sandbox`. Fail in the constructor with
`InvalidConfiguration` when the sandbox cannot keep the contract on this
machine, instead of running in a weaker mode. Workspace accepts only
`location: "local"` sandboxes; Code Mode needs only `spawn`, with `node` on the
sandbox's PATH and two-way stdio.

Check your sandbox with the public conformance suite (Vitest is an optional peer
dependency of this entry):

```ts
import { sandboxConformance } from "@beavory/sandbox/testing";

sandboxConformance("MySandbox", (options) => new MySandbox(options));
```

The factory receives a fresh project directory (under your home directory, so
it is outside the temporary directory), the paths to deny and the hosts to
allow and refuse (empty except in the `allowedDomains` and `deniedDomains`
cases). A third argument adjusts the suite: `allowedDomains: false` skips those
cases for a sandbox without
allow-listing, and `hostName` (default `localhost`) is how a command inside
the sandbox names this machine, where the suite serves the allowed host
(`DockerSandbox` passes `host.docker.internal`). The suite checks that a
command:

- starts in `root` and reports stdout, stderr and its exit code;
- runs in a `cwd` inside `root`, given relative or absolute or through a link
  to a directory inside `root`, and that a `cwd` of `..`, `/`, a missing
  directory or a link leading out of `root` rejects with `InvalidConfiguration`;
- exits with 127 when the program does not exist, and that a program name
  starting with `-` rejects with `InvalidConfiguration`;
- gets `env` on top of a base environment that keeps `PATH`;
- has two-way stdin, takes 1 MiB of input, and its output keeps flowing after
  stdin closes, also when it ends without reading its input;
- finds a file it wrote to the temporary directory (`$TMPDIR`, else `/tmp`) in
  the next command;
- writes files visible at the same relative path (on the host, or through
  `files` for a remote sandbox) and nothing in the parent of `root` or the
  home directory;
- sees the files `files` writes, whose `stat`, `read` ranges and one-step `write`
  behave as documented (skipped for a local sandbox without `files`);
- cannot reach a server on the host's loopback or external address;
- reaches a host listed in `allowedDomains` through the proxy, but not a host
  that is not listed;
- cannot reach a host in `deniedDomains` although it is allowed, nor this
  machine through `*`;
- cannot connect to a host Unix socket in the temporary directory (not run on
  Windows hosts);
- cannot read `.env` or a denied directory, nor a `.env.local` created after
  start (rejecting the spawn with `SandboxRestartRequired` also passes);
- dies with its whole tree on `kill()` within 5 seconds, reporting exit code 137;
- leaves nothing running in the background once it has exited and `kill()`
  returned;
- killed by `SIGTERM` reports 143;
- cannot write `.git/hooks`, `.git/config` or `.git/info`, remove them or
  rename `.git`, but can write elsewhere in `.git`;
- and that concurrent `start()` calls share one start, and that `close()`
  kills a running command within 5 seconds, can be called twice, and makes
  `start()`, `spawn()` (even with a bad `cwd` or program name) and, for a
  remote sandbox, `files` reject with `SandboxClosed`.

The probes need `sh`, `mkdir` and `ln` (the `cwd` check) and, for the network checks, one of `node`, `bash`, `curl`,
`wget` or `nc` (`node`, `python3`, `curl` or `nc` for the socket check; `curl`,
`wget` or `node` for the `allowedDomains` and `deniedDomains` checks); a case
with none of them fails rather than passing untested. Each case allows 120
seconds, so a sandbox can pull an image in `start()`.

A `SandboxProvider` has its own suite; run `sandboxConformance` on what its
`get()` returns too. A remote sandbox skips the `.env` and `.git` cases, which
protect files of the host.

```ts
import { sandboxProviderConformance } from "@beavory/sandbox/testing";

// Each call returns a separate client of the same sandboxes.
sandboxProviderConformance("MySandboxes", () => new MySandboxes());
```

## Tests

`pnpm test` runs the conformance suite against `LocalSandbox` when bubblewrap
works (or on macOS) and against `DockerSandbox` when Docker Engine answers on
its default socket; otherwise those suites skip, and skipped suites verify
nothing. `BEAVORY_TEST_DOCKER_HOST=name:port` with `BEAVORY_TEST_DOCKER_CERTS`, a
directory with `ca.pem`, `cert.pem` and `key.pem`, runs the `DockerSandboxes`
suite on Docker on another machine.

## Boot runner

The package also holds the Firecracker boot runner from phase 1 of the microVM
plan ([TD-009](../../docs/technical-debt.md#td-009--linux-microvm-sandbox)). It
is not exported and is source-only: it is not in the published package. `src/boot.ts` boots one guest and waits for it to shut down. It
requires Linux x86_64 with access to `/dev/kvm`:

```sh
node src/boot.ts <firecracker> <linux-kernel> <rootfs.ext4>
```

The guest has 1 vCPU, 128 MiB RAM, a read-only root filesystem and no network
device. Serial output goes to stdout. The runner kills Firecracker if the guest is
still running after 15 seconds. It exits with 2 for bad usage and 1 for errors.

`test/boot.test.ts` runs with `pnpm test` on any host and checks the usage and
artifact errors. `test/boot.sh` boots real guests and needs a KVM host, `mke2fs`
and systemd:

```sh
bash test/boot.sh <node> <firecracker> <linux-kernel> <static-guest-init>
```

Build `<static-guest-init>` from `test/fixtures/init.rs` as a static Linux binary,
for example with the `x86_64-unknown-linux-musl` Rust target.
