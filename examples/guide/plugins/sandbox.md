---
title: Sandbox
description: "Run commands of an Agent in isolation, on your machine or in Docker."
---
# Sandbox

A sandbox runs the commands an agent starts away from the rest of your machine. When a model writes shell commands or scripts, it can make mistakes, and the text it reads (a web page, an issue, a file) can tell it to do things you did not ask for. A sandbox limits what such a command can reach: it can read and write the project directory, it has no network unless you allow hosts, and it cannot read your credentials.

`@beavory/sandbox` defines the `Sandbox` interface and ships two implementations: `LocalSandbox`, which wraps each process in the operating system's own sandbox, and `DockerSandbox`, which runs commands in a container. For a server with many users, [`DockerSandboxes`](#dockersandboxes) gives each user a sandbox of their own. [Workspace tools](workspace-tools/index.md) run `exec_command` through a sandbox, and [Code Mode](code-mode/index.md) runs its scripts in one. Neither plugin knows which kind you passed, so changing the isolation level is a one-line change.

## Quickstart

Install the package:

```npm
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
| macOS | `LocalSandbox` | `sandbox-exec` with a profile that denies writes outside the project and all network. Not tested in CI, and not a boundary against hostile commands (see [LocalSandbox](#localsandbox)). |
| Any OS with Docker, including Windows | `DockerSandbox` | One container per sandbox. Only the project directory is mounted; the rest of the host is out of reach. |
| A server with many users, such as a chatbot | [`DockerSandboxes`](#dockersandboxes) | One container per user, with its own files. Nothing of the host is mounted. |
| Another engine, a remote runner, an in-house service | Your own class implementing `Sandbox` | Whatever you build, checked with the conformance suite. |
| A machine where you trust the model with your user account | No sandbox: `new WorkspacePlugin({ root })`, `new CodeModePlugin({ tools })` | Nothing. Commands run with your operating-system permissions. |

There is no "no isolation" sandbox class: leave the sandbox out. `LocalSandbox` has no Windows implementation. On Windows use `DockerSandbox`, or run your application inside WSL and use `LocalSandbox` there.

## Choosing a sandbox

| | `LocalSandbox` | `DockerSandbox` | No sandbox |
| --- | --- | --- | --- |
| Runs on | Linux, macOS | Any OS with Docker Engine | Any OS |
| Rest of the host | Readable, not writable | Not visible | Readable and writable |
| Your home directory | Readable except denied paths | Not visible | Fully accessible |
| Network | None, or the hosts you open through a proxy | None, or the hosts you open through a proxy container | Unrestricted |
| New `.env*` after start | Hidden from the next command | `SandboxRestartRequired` | Readable |
| Start cost | Small, per command | One container per sandbox, plus an image pull the first time | None |
| Left behind after a crash | Temporary directories, only if Node was killed by a signal | Stopped, labeled containers and networks | Nothing |

## Start, use and close

A sandbox belongs to you, not to the plugin that uses it. You start it and you close it.

A sandbox moves through three steps:

1. **Construct.** The constructor validates options and the platform and throws `InvalidConfiguration` when the sandbox cannot work here. It does no slow work.
2. **Start.** `start()` prepares the sandbox. `LocalSandbox` creates its temporary directory (and the proxy if you allowed hosts). `DockerSandbox` checks the engine, pulls the image if needed and creates the container. `start()` is idempotent and concurrent calls share one start; `spawn()` calls it for you.
3. **Close.** `close()` kills running commands and removes what the sandbox created: the temporary directory, the container, the proxy and the network. Files written in the project stay. `start()` and `spawn()` after `close()` reject with `SandboxClosed`, so a closed sandbox cannot be reused.

**You own the sandbox.** Workspace and Code Mode call `start()` in their `setup()`, so a sandbox that cannot start (Docker not running, image not found) fails `controller.initialize()` with `SandboxUnavailable` instead of failing the model's first command. They never call `close()`, so one instance can serve several plugins, and you close it after the Controller:

```ts
import { Agent, Controller } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";
import { z } from "zod";

const listEvents = createTool({
  name: "listEvents",
  description: "List calendar events on one day.",
  inputSchema: z.object({ date: z.string().describe("YYYY-MM-DD") }),
  execute: () => [{ title: "Standup", start: "09:00" }],
});

const sandbox = new DockerSandbox({ root: process.cwd() });
const agent = new Agent({ id: "assistant", model: new MockModel([{ text: "Ready." }]) });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents] }, sandbox }),
  ],
});

try {
  await controller.initialize(); // starts the sandbox once, for both plugins
  await agent.generate("Get ready.");
} finally {
  await controller.dispose();
  await sandbox.close(); // after the Controller: plugins never close it
}
```

Every command shares the sandbox's temporary directory, caches and (for Docker) container. To keep users or conversations apart, create one sandbox per Controller and close each yourself.

If your process ends before `close()`, `LocalSandbox` still removes its temporary directories, as long as Node runs its `exit` event: an uncaught error or `process.exit()` does, but a kill signal such as an unhandled Ctrl+C does not. With `DockerSandbox` the container and its commands end too, but the stopped container and its network stay behind. They carry the `beavory.sandbox` label, so you can remove them:

```sh
docker rm -f $(docker ps -aq --filter label=beavory.sandbox)
docker network rm $(docker network ls -q --filter label=beavory.sandbox)
```

This also removes the sandboxes of applications that are still running.

## LocalSandbox

`LocalSandbox` needs no container and starts fast. It works on Linux and macOS.

`LocalSandbox` starts a new operating-system sandbox around every command. There is no long-running process to manage, and starting a command costs about as much as starting it without a sandbox.

On Linux, each command runs under bubblewrap with:

- **A read-only host.** The whole filesystem is mounted read-only. The project directory is mounted read-write, and so is the sandbox's private temporary directory. Commands can still *read* most of the host, including your home directory, except the paths listed in [Keep secrets out of reach](#keep-secrets-out-of-reach).
- **No network.** The command gets its own network namespace with only loopback. Without a network there is no DNS either. See [Allow network access to some hosts](#allow-network-access-to-some-hosts).
- **Its own process tree.** A private PID namespace, a new session (so it cannot inject input into your terminal) and `--die-with-parent`, so commands die if your process does.
- **No host sockets.** `/run`, `/var/run` and `/mnt/wsl` are replaced by empty directories, so ssh-agent, D-Bus, container engine sockets and WSL interop are out of reach, including sockets created while the command runs. A few files that `/etc/resolv.conf` may point to are put back read-only.
- **A private temporary directory.** Commands see it as `/tmp` and at the host's temporary directory path, so `TMPDIR` keeps working. Other sandboxes' files there stay out of sight. Files in it last between commands until `close()`.

On macOS, each command runs under `/usr/bin/sandbox-exec` with a profile that allows reads, denies writes outside the project and the temporary directory, denies reads of the hidden paths, and denies all network except the proxy port. macOS cannot remap `/tmp`, so `/tmp` stays the host's (read-only) and `TMPDIR` points at the private directory. This profile is not tested in CI: check it on a Mac before you rely on it. The profile also starts from `(allow default)`: beyond file writes, hidden paths and network, everything stays allowed, including launchd and Mach services and DNS through mDNSResponder. A command can ask other processes to act for it outside the sandbox (`open`, `osascript` or `launchctl` start programs that run unsandboxed) and can leak data through name lookups. On macOS, `LocalSandbox` contains mistakes, not a hostile command; use `DockerSandbox` when commands may be hostile.

Commands get only a few variables from your environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `TERM` and `TMPDIR`. Your API keys and tokens stay with your process. Anything you pass in `spawn(file, { env })` is added on top. Both built-in sandboxes start the program through `/bin/sh -c 'exec "$@"'`, so a missing program exits 127 as in a shell. The shell adds `PWD` (bash also `SHLVL`), and dash drops `env` names that are not shell identifiers, such as `A-B`. A program name that starts with `-` would read as an option to `exec`, so `spawn()` rejects it with `InvalidConfiguration`.

Two details protect the launcher itself. On Linux, `LocalSandbox` looks for `bwrap` in `/usr/bin`, `/bin` and `/usr/local/bin` before your `PATH`, and skips any directory a command could write (such as `<root>/node_modules/.bin`), so a command cannot plant a fake `bwrap` for the next one. Environment values are passed to bubblewrap through a file descriptor, so they never appear in the host's process list.

### Package caches

Package managers write caches in your home directory, which is read-only inside the sandbox. By default `LocalSandbox` points them into `.caches` in its temporary directory instead (`npm_config_cache`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `PIP_CACHE_DIR`, `GOCACHE`, `GOMODCACHE` and `COREPACK_HOME`). `npm install` works, but every new sandbox starts with empty caches and downloads everything again through the allowed hosts. `CARGO_HOME` is left alone, because it also holds cargo's configuration; point it into the temporary directory yourself if cargo must download crates.

`writableCaches: true` makes your real caches writable instead (`~/.npm`, `~/.cache`, `~/.local/share/pnpm/store`, `~/.cargo/registry` and `~/go/pkg`, when they exist):

```ts
import { LocalSandbox } from "@beavory/sandbox";

const sandbox = new LocalSandbox({ root: process.cwd(), writableCaches: true });
```

This is faster, but it lets a command plant code that your machine later runs outside the sandbox: Corepack runs pnpm and Yarn from `~/.cache/node/corepack`, `npx` runs packages from `~/.npm/_npx`, and Go reuses `~/.cache/go-build`. Turn it on only for commands you trust.

## DockerSandbox

`DockerSandbox` works wherever Docker runs, including Windows, and gives the commands their own file system.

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

## DockerSandboxes

`DockerSandbox` works on a project directory of the machine it runs on. A chatbot has no such directory: each user sends files, the agent runs commands on them, and the results must still be there tomorrow, whichever server answers. `DockerSandboxes` keeps one sandbox per name for that, usually one per user:

```ts
import { DockerSandboxes } from "@beavory/sandbox";

const sandboxes = new DockerSandboxes({
  maxRunning: 50,
  memoryBytes: 512 * 1024 ** 2,
  cpus: 0.5,
});

/** Totals a CSV file the user sent, in that user's own sandbox. */
export async function totalSales(userId: string, csv: Uint8Array): Promise<string> {
  const sandbox = await sandboxes.get(userId);
  await sandbox.files!.write("uploads/sales.csv", csv);
  const child = await sandbox.spawn("awk", {
    args: ["-F,", "NR > 1 { total += $2 } END { print total }", "uploads/sales.csv"],
  });
  await child.stdin.close();
  const [total] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return total.trim();
}
```

Create `DockerSandboxes` once, when your server starts, not once per user. Creating it starts no sandbox: it only holds the settings, and `get()` hands out the sandbox of each user.

What happens to the sandbox of a user:

1. **The first `get("user-42")` creates it.** Later calls return the same one, from any server that uses the same Docker. Two servers asking at the same moment share it too.
2. **Unused, it stops by itself** after `idleMs` (5 minutes by default). Its files and the software installed in it stay on disk, and it uses no memory.
3. **The next use starts it again.** A sandbox you already hold works on after a stop: `spawn()` and `files` start it when needed.
4. **`remove("user-42")` deletes it** with everything in it, for example when the user deletes their account.

Your servers hold no state about this. When one crashes, the others go on, and a sandbox only it was using stops after `idleMs`, along with commands that still ran in it.

Use one name per user, not per chat: a user's chats then share files, and a hundred chats cost one sandbox. The name can be any string of up to 256 characters.

| Option | Default | What it does |
| --- | --- | --- |
| `maxRunning` | 20 | Most sandboxes running at once on this Docker, counted over all servers. When it is reached, `get()` stops the sandbox unused longest. |
| `waitMs` | 60 seconds | How long `get()` waits while all of them are in use, before it rejects with `SandboxCapacity`. |
| `idleMs` | 5 minutes | When an unused sandbox stops, at least 10 seconds. `false` keeps it running, also after Docker restarts. |
| `cpus` | no limit | Processors each sandbox may use, such as `0.5`. |
| `setup` | none | Shell commands that add to the image, see [What is installed](#what-is-installed). |
| `allowedDomains` | `["*"]` | Hosts commands may reach. The public internet by default; `[]` for no network. |
| `env` | none | Environment variables of every command. Commands can read them all, so never put an API key here. |
| `host`, `port`, `ca`, `cert`, `key` | this machine | Docker on another machine, see [Run sandboxes on another machine](#run-sandboxes-on-another-machine). |

`memoryBytes`, `pidsLimit`, `deniedDomains` and `socketPath` work as in `DockerSandbox`; `image` has [its own default](#what-is-installed). A changed `image`, `setup` or limit applies to new sandboxes; changed domains apply to existing ones at the next `get()`.

`list()` returns the sandboxes a page at a time, with their status and when they last ran. This removes those unused for 30 days:

```ts
import { DockerSandboxes } from "@beavory/sandbox";

const sandboxes = new DockerSandboxes();
const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
let cursor: string | undefined;
do {
  const page = await sandboxes.list({ cursor });
  for (const { name, lastUsedAt } of page.items) {
    if (lastUsedAt < cutoff) await sandboxes.remove(name);
  }
  cursor = page.nextCursor;
} while (cursor);
```

Some behavior to plan for:

- **Files are separate from your server.** Commands run as an ordinary user in `/home/user`, and `files` reads and writes there. Workspace's file tools work on a directory of your server, so `WorkspacePlugin` does not accept these sandboxes yet.
- **`close()` ends only the commands you started through that sandbox object.** The sandbox stays for its other users. You do not need to call it for the sandbox to stop when unused.
- **One Docker is one machine.** All sandboxes run on one Docker Engine, and their files live on its disk. Servers share sandboxes only when they use the same one. There is no limit on disk use, and removing Docker's data removes the files.
- **Applications share names.** Two applications on the same Docker that use the same name get the same sandbox. Put the application in the name, such as `shop:user-42`.
- **A container shares the host's kernel.** For users you do not trust, [keep Docker on a machine of its own](#run-sandboxes-on-another-machine), away from your servers and their credentials.
- **`maxRunning` can be passed briefly** by servers that start sandboxes at the same moment, by one each.

### What is installed

You do not prepare anything. The first time, `DockerSandboxes` builds an image on that Docker, which takes a minute or two; after that a new sandbox starts in under a second. It has Python 3 with `pip`, Node.js 24 with `npm`, `git`, `curl`, `unzip` and a C compiler.

Nobody can list in advance what every task needs, so commands install the rest themselves: `pip install pandas`, `npm install`, or `git clone` and the setup of that repository. What they install stays in the user's sandbox for the next time.

Commands are not root, so `apt-get install` fails. Programs that need it go into `setup`:

```ts
import { DockerSandboxes } from "@beavory/sandbox";

const sandboxes = new DockerSandboxes({
  setup: "apt-get update && apt-get install -y ffmpeg",
});
```

`setup` runs as root, once on each Docker and not once per user: the result becomes the image of every new sandbox. The first `get()` waits for it, at most 10 minutes. When you change it, it runs again, and new sandboxes get the result. When a command in it fails, `get()` rejects with what the command printed. The image keeps the text of `setup`, so do not put a password in it.

- **The network is open.** Unlike the other sandboxes, these reach the public internet unless you say otherwise, because installing needs it. Your own network, other sandboxes and `169.254.169.254` stay closed. A command can therefore send the files of its user anywhere. When they must not leave, list the hosts you need, such as `allowedDomains: ["pypi.org", "files.pythonhosted.org", "registry.npmjs.org"]`, or pass `[]` for no network.
- **Check a suspicious repository in a sandbox of its own**, such as `check:user-42`, and `remove()` it afterwards. Its code can read every file in the sandbox it runs in, and send it out.

To use an image of your own, name it. It needs `sh`, and an image Docker does not have is pulled without credentials:

```ts
import { DockerSandboxes } from "@beavory/sandbox";

const sandboxes = new DockerSandboxes({ image: "python:3.13-slim" });
```

A changed image reaches new sandboxes only. Existing ones keep theirs until you `remove()` them, which deletes their files too.

### Run sandboxes on another machine

By default the sandboxes share the machine of your server: its memory, its disk, and its fate when a user breaks out of a container. With `host`, they run on a machine of their own, and all your servers can use it:

```ts
import { readFileSync } from "node:fs";
import { DockerSandboxes } from "@beavory/sandbox";

const sandboxes = new DockerSandboxes({
  host: "10.0.0.5", // the machine that runs the sandboxes
  ca: readFileSync("certs/ca.pem"),
  cert: readFileSync("certs/cert.pem"),
  key: readFileSync("certs/key.pem"),
});
```

Whoever controls Docker controls its machine, so Beavory connects only with certificates: `ca` proves the machine is yours, and `cert` with `key` proves to Docker that your server may connect. You create them once.

**1. Create the certificates** on the sandbox machine, here an Ubuntu server with Docker installed. Replace `10.0.0.5` with the address your servers use; for a host name, write `DNS:sandbox.internal` instead of `IP:10.0.0.5`:

```sh
mkdir -p ~/docker-certs && cd ~/docker-certs
# Your own certificate authority
openssl req -x509 -newkey rsa:4096 -nodes -days 825 -subj "/CN=sandbox-ca" -keyout ca-key.pem -out ca.pem
# The certificate of this machine
openssl req -newkey rsa:4096 -nodes -subj "/CN=sandbox" -keyout server-key.pem -out server.csr
printf "subjectAltName=IP:10.0.0.5\nextendedKeyUsage=serverAuth" > server.cnf
openssl x509 -req -days 825 -in server.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -extfile server.cnf -out server-cert.pem
# The certificate of your servers
openssl req -newkey rsa:4096 -nodes -subj "/CN=beavory" -keyout key.pem -out client.csr
printf "extendedKeyUsage=clientAuth" > client.cnf
openssl x509 -req -days 825 -in client.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -extfile client.cnf -out cert.pem
chmod 600 *key.pem
sudo mkdir -p /etc/docker/certs && sudo cp ca.pem server-cert.pem server-key.pem /etc/docker/certs/
```

**2. Let Docker listen on port 2376.** Run `sudo systemctl edit docker`, add these lines and save:

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/dockerd -H fd:// -H tcp://0.0.0.0:2376 --containerd=/run/containerd/containerd.sock --tlsverify --tlscacert=/etc/docker/certs/ca.pem --tlscert=/etc/docker/certs/server-cert.pem --tlskey=/etc/docker/certs/server-key.pem
```

Then run `sudo systemctl restart docker`. Keep `--tlsverify`: without it, Docker takes orders from anyone who reaches the port.

**3. Open port 2376 to your servers only.** On AWS, add an inbound rule to the security group of the sandbox machine whose source is the security group of your servers. Never open it to `0.0.0.0/0`.

**4. Copy `ca.pem`, `cert.pem` and `key.pem` to your servers.** Whoever has `key.pem` and `cert.pem` controls the sandbox machine, so keep them out of git and readable only by your server. `ca-key.pem` can sign new certificates: store it somewhere safe, off both machines.

**5. Check the connection** from a server. This prints the sandboxes, an empty list at first:

```ts
import { readFileSync } from "node:fs";
import { DockerSandboxes } from "@beavory/sandbox";

const sandboxes = new DockerSandboxes({
  host: "10.0.0.5",
  ca: readFileSync("certs/ca.pem"),
  cert: readFileSync("certs/cert.pem"),
  key: readFileSync("certs/key.pem"),
});
console.log(await sandboxes.list());
```

| The error says | Likely cause |
| --- | --- |
| `ECONNREFUSED` | Docker does not listen on the port. Check step 2 with `sudo systemctl status docker`. |
| `no answer`, `ETIMEDOUT` or a timeout | The port is closed on the way. Check step 3. |
| `does not match certificate's altnames` | The server certificate names another address. Repeat step 1 with the address in `host`. |
| `self-signed certificate` or `unable to verify` | `ca` is not the authority that signed the server's certificate. |
| `certificate required` or `unknown ca` | Docker does not accept `cert`. Create it again with the `ca.pem` Docker uses. |

The certificates end after 825 days; create new ones before that. One machine runs all sandboxes of a `DockerSandboxes`. Beavory does not spread them over several.

To keep sandboxes somewhere else, such as a cloud service, implement `SandboxProvider` (see [Write your own](#write-your-own)).

## Network and secrets

By default a command has no network (with [`DockerSandboxes`](#dockersandboxes), it has the public internet) and cannot read your credentials. Open only what the task needs.

### Allow network access to some hosts

Commands have no network by default. List the hosts they may reach in `allowedDomains`:

```ts
import { LocalSandbox } from "@beavory/sandbox";

const sandbox = new LocalSandbox({
  root: process.cwd(),
  allowedDomains: ["registry.npmjs.org", "*.github.com"],
});
```

Traffic goes through an HTTP proxy that only forwards to the listed hosts. The sandbox sets `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy` and `https_proxy` for every command, so `npm`, `pip`, `curl` and `git` over HTTPS find it without configuration. Names match without case. `*.github.com` matches every subdomain of `github.com` but not `github.com` itself; list both if you need both. Each entry is a host name or an IP address. Names are dot-separated labels of letters, digits, `-` and `_` that do not start or end with `-`, at most 253 characters, optionally after `*.`. An IPv4 address must be a dotted quad (`127.0.0.1`). Entries are normalised the way the proxy sees a request's host: names are lowercased, a Unicode name becomes its punycode form (`bücher.de` matches as `xn--bcher-kva.de`), and IPv6 is bracketed (`::1` is `[::1]`). Anything else makes the constructor throw `InvalidConfiguration` naming the entry's index (`sandbox.allowedDomains[2]`), not its value: `*.`, a URL, a port, `*.` before an IP address, and entries the proxy would read as another host. A name must read back as written, as given or as its Unicode form (compared in Unicode NFC, so an accent written decomposed, such as `u` plus a combining diaeresis, counts as the composed `ü`): `%` (`ex%61mple.com`), whitespace, characters the parser drops, such as a soft hyphen, and characters it maps to others, such as fullwidth letters (`ｅxample.com`), ideographic dots (`example。com`) or ligatures (`ﬁle.com`), are rejected, while valid internationalised names, including ones with a zero-width joiner or non-joiner, are kept. IPv4 shorthand (`0`, `127.1`, `0x7f.0.0.1`, `010.0.0.1`) is rejected too, and IPv6 must be a valid address.

- The proxy forwards plain HTTP requests and HTTPS `CONNECT` tunnels. For HTTPS it sees only the host name, not the URL, so allowing a host allows every path on it.
- A tool that ignores the proxy variables gets no network at all: there is no route out except the proxy. This includes raw TCP, SSH (`git@github.com:...`) and DNS lookups. The proxy resolves names for the command.
- `LocalSandbox` runs the proxy in your process. On Linux it listens on a Unix socket, and a small Node bridge inside the sandbox relays a loopback port to it. On macOS it listens on a loopback port that the profile allows.
- `DockerSandbox` puts the container on an internal network whose only exit is a proxy sidecar container (always `node:24-slim`). `host.docker.internal` names your machine, if you list it.

### Open the internet except some hosts

An agent that browses the web or looks up documentation cannot name every host in advance. `"*"` in `allowedDomains` opens the public internet, and `deniedDomains` closes hosts again:

```ts
import { DockerSandbox } from "@beavory/sandbox";

const sandbox = new DockerSandbox({
  root: process.cwd(),
  allowedDomains: ["*"],
  deniedDomains: ["*.facebook.com", "pastebin.com"],
});
```

- **A denied host stays denied**, also when `allowedDomains` lists it. So you can open a group and leave one out: allow `*.github.com` and deny `gist.github.com`. Entries follow the same rules as in `allowedDomains`; `"*"` is not one of them.
- **`"*"` leaves out your own network.** This machine, private addresses such as `10.0.0.5`, and `169.254.169.254`, where cloud machines hand out credentials, stay closed. The proxy checks the address a name resolves to, so a public name that points inside is refused too. To reach one of them, list it as well: `["*", "localhost"]`.
- **`deniedDomains` alone throws `InvalidConfiguration`**, because without `allowedDomains` there is no network to narrow.

> [!WARNING]
> A deny list does not stop a leak. A command can send your code to any host you did not deny, and a denied site may be reachable through another name or its IP address. When the project holds code or data that must not leave, list the hosts you need in `allowedDomains` instead.

`DockerSandbox` cannot see your machine's public IP address from its proxy container. If your server has one, add it to `deniedDomains`.

### Keep secrets out of reach

Every sandbox hides these paths from commands, whether or not you configure anything: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.npmrc`, `~/.netrc`, `~/.config/gh`, `~/.git-credentials`, and every file or directory whose name starts with `.env` at the top of the project. On Linux and in Docker a hidden directory or file appears empty; on macOS reading it fails. Add more with `denyRead`; relative paths start at the project root and `~` is your home directory:

```ts
import { LocalSandbox } from "@beavory/sandbox";

const sandbox = new LocalSandbox({
  root: process.cwd(),
  denyRead: ["secrets", "config/production.json", "~/.config/my-cli"],
});
```

Things that are easy to miss:

- **`LocalSandbox` hides only the listed paths.** The rest of your home directory stays readable. If you keep tokens elsewhere, such as `~/.config/my-cli`, add them to `denyRead`. Unix sockets under your home directory are reachable unless denied.
- **`denyRead` applies to commands only.** Workspace's file tools (`read_file`, `edit_file`, `apply_patch`) run on the host and can read any file in the project, `.env` included. Turn off `read_file` or check paths in a `tool.before` hook if the model must not see such files. See [Workspace tools](workspace-tools/index.md).
- **`LocalSandbox` rechecks for every command.** A `.env.local` that appears after the sandbox started is hidden from the next command.
- **`DockerSandbox` hides paths when it creates the container.** Mounts cannot change afterwards. If a denied path appears later, or a hidden file is replaced, every later `spawn()` rejects with `SandboxRestartRequired`. The model can cause this itself: `cp .env.example .env`, or `edit_file` rewriting `.env.example`. Because plugins hold the sandbox and `close()` is final, recovering means a new sandbox, new plugins and a new Controller. Create the `.env*` files your project needs before you start, or use `LocalSandbox`.
- **`DockerSandbox` mounts only the project**, so `denyRead` entries outside it have nothing to hide and are ignored.

### Keep git metadata out of reach

The project's git metadata names programs your own git runs later, outside the sandbox: hooks in `.git/hooks`, and `core.fsmonitor`, `core.hooksPath` or filters in `.git/config`. If a command could write them, your next `git status` would run its code on the host. So every sandbox keeps them as they are:

- When `<root>/.git` is a directory, `.git/hooks`, `.git/config` and `.git/info` are read-only, and `.git` itself is mounted in place so a command cannot rename or remove it and put its own in its place. The rest of `.git` stays writable, so `git add` and `git commit` work inside the sandbox. A command that tries `git config` or `git remote add` fails.
- When `<root>/.git` is a file (a git worktree or submodule), that file is read-only, so a command cannot point it at a git directory of its own.

Its limits:

- **What exists when protection is set up.** `LocalSandbox` checks before every command; `DockerSandbox` only when it creates the container. A repository a command creates (`git init`) is unprotected until the next command for `LocalSandbox`, and for the life of a `DockerSandbox`.
- **Only the top-level `.git`.** Nested repositories and submodule metadata in `.git/modules` are not covered.
- **Links.** If `hooks`, `config` or `info` is a link, its target is protected, but a command can replace the link itself.
- **A git directory outside the project** (a worktree's) is covered only by the usual rules: read-only for `LocalSandbox`, not mounted at all for `DockerSandbox`.

## Sandbox errors

A command that fails is a normal result. A sandbox that fails is an error, and your code should know the difference.

Sandbox errors are `BeavorySandboxError`, a `BeavoryError` with a `code`:

- `InvalidConfiguration`: bad options, or a platform the sandbox cannot run on, such as `LocalSandbox` on Windows or Linux without working bubblewrap. Thrown by the constructor. Fix the setup; there is no weaker fallback. `spawn()` also rejects with it, before starting the command, when `cwd` is not a string, leads outside the root (also through a link, resolved the way commands see it) or is not an existing directory that commands can enter, and when the program name is empty or starts with `-`. `LocalSandbox` checks all of this before starting anything. `DockerSandbox` rejects a `cwd` that is not a string or that leaves the root as written, such as `..`, before contacting Docker; it resolves links and checks the directory inside the container, so it may start the container and runs one short check first.
- `SandboxUnavailable`: `start()` failed. Docker is not running or not ready, the image could not be pulled, or the proxy container did not start. Through a plugin this fails `controller.initialize()`.
- `SandboxEngineFailed`: a Docker Engine call failed after the sandbox started, or `kill()` could not end the command. Close the sandbox and create a new one.
- `SandboxRestartRequired`: `DockerSandbox` only, see [Start, use and close](#start-use-and-close).
- `SandboxCapacity`: `DockerSandboxes` only. `maxRunning` sandboxes are in use and none became free within `waitMs`. Try again later, or raise `maxRunning`.
- `SandboxClosed`: `start()` or `spawn()` after `close()`.

When the failing call is a tool call, such as `exec_command`, the model receives the error message as the tool result and the run continues. A failed command is not an error: it returns its exit code. A program that is not on the sandbox's `PATH` exits with 127, as in a shell. A command killed by a signal reports exit code 128 plus the signal number (137 for `SIGKILL`) and `signal: null`, as shells do.

## Write your own

Your company may already have a way to run untrusted code. Wrap it once, and Workspace and Code Mode can use it.

Implement the `Sandbox` interface for anything Beavory does not ship. Declare how strong the isolation is and whether commands see the host's project directory:

```ts
import type { Sandbox, SandboxProcess, SandboxSpawnOptions } from "@beavory/sandbox";

export class MySandbox implements Sandbox {
  readonly isolation = "container";
  readonly location = "local";
  readonly root: string;     // the project directory as commands see it
  readonly hostRoot: string; // the same directory on the host

  constructor(options: { root: string; denyRead?: readonly string[]; allowedDomains?: readonly string[]; deniedDomains?: readonly string[] }) {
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

A sandbox with `location: "remote"` has its own filesystem instead of `hostRoot` and must provide `files` with `stat(path)`, `read(path, range?)` and `write(path, data, options?)`. Workspace accepts only `location: "local"` sandboxes, because its file tools work on the project directory on the host. Code Mode needs only `spawn`, with `node` on the sandbox's `PATH` and two-way stdio. Throw `InvalidConfiguration` from the constructor when your sandbox cannot keep the contract on this machine.

Then run the same conformance suite the built-in sandboxes pass. Save this as `my-sandbox.test.ts` and run it with Vitest:

```ts
import { sandboxConformance } from "@beavory/sandbox/testing";
import { MySandbox } from "./my-sandbox.js";

sandboxConformance("MySandbox", (options) => new MySandbox(options));
```

The suite gives your factory a fresh project directory, the paths to deny and the hosts to allow and to refuse (empty lists except in the `allowedDomains` and `deniedDomains` cases), then checks that commands start in the root and report output and exit codes, run in a `cwd` inside the root (also through a link to a directory inside it) while one outside, missing or reached through a link leading out of the root is rejected with `InvalidConfiguration`, exit with 127 for a missing program while a name starting with `-` is rejected with `InvalidConfiguration`, add `env` to a base environment that keeps `PATH`, have two-way stdin, keep files in the temporary directory between commands, write nothing outside the root, have no network, reach a host listed in `allowedDomains` through the proxy but not another host, are refused a host in `deniedDomains` and, with `"*"`, your machine, cannot read `.env` or denied paths (including a `.env.local` created after start, where rejecting with `SandboxRestartRequired` also passes), die with their whole tree on `kill()`, and report signals as 128 plus the signal number, and cannot write `.git/hooks`, `.git/config` or `.git/info` or rename `.git` while the rest of `.git` stays writable. It also checks that concurrent `start()` calls share one start, and that `close()` kills a running command within 5 seconds, can be called twice and makes `start()`, `spawn()` (even with a bad `cwd` or program name) and, for a remote sandbox, `files` reject with `SandboxClosed`. Every probe needs `sh`, and the `cwd` check also `mkdir` and `ln`. A check that needs a tool the sandbox lacks, such as `curl` or `node` for the network probes, fails instead of passing untested.

A third argument adjusts the suite. Pass `{ allowedDomains: false }` for a sandbox without allow-listing, which skips the `allowedDomains` and `deniedDomains` cases. The suite serves the allowed host from your machine, so pass `hostName` when commands inside the sandbox name your machine by something other than `localhost`: `DockerSandbox` passes `{ hostName: "host.docker.internal" }`. Each case allows 120 seconds, so your `start()` can pull an image.

### Your own provider

`DockerSandboxes` implements `SandboxProvider`: `get(name)`, `stop(name)`, `remove(name)` and `list()`. Implement the same four methods to keep named sandboxes in a cloud service, and check them with the suite `DockerSandboxes` passes. `MySandboxes` stands for your class:

```ts
import { sandboxProviderConformance } from "@beavory/sandbox/testing";
import { MySandboxes } from "./my-sandboxes.js";

sandboxProviderConformance("MySandboxes", () => new MySandboxes());
```

Each call of the function must return a separate client of the same sandboxes, as another server would be.

## Related

| Goal | Start here |
| --- | --- |
| Give an agent file and shell tools | [Workspace tools](workspace-tools/index.md) |
| Run model-written scripts that call your tools | [Code Mode](code-mode/index.md) |
| Ask a person before a command runs | [Plugins and hooks](plugins-and-hooks/index.md) |
| Every option, guarantee and error code | [`@beavory/sandbox` README](../../../packages/sandbox/README.md) |
