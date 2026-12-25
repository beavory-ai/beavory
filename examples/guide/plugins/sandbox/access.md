---
title: Network and secrets
description: "Allow some hosts, and keep credentials and git settings out of reach."
---

# Network and secrets

By default a command has no network and cannot read your credentials. Open only what the task needs.

## Allow network access to some hosts

Commands have no network by default. List the hosts they may reach in `allowedDomains`:

```ts
import { LocalSandbox } from "@beavory/sandbox";

const sandbox = new LocalSandbox({
  root: process.cwd(),
  allowedDomains: ["registry.npmjs.org", "*.github.com"],
});
```

Traffic goes through an HTTP proxy that only forwards to the listed hosts. The sandbox sets `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy` and `https_proxy` for every command, so `npm`, `pip`, `curl` and `git` over HTTPS find it without configuration. Names match without case. `*.github.com` matches every subdomain of `github.com` but not `github.com` itself; list both if you need both. Each entry is a host name or an IP address. Names are dot-separated labels of letters, digits, `-` and `_` that do not start or end with `-`, at most 253 characters, optionally after `*.`. An IPv4 address must be a dotted quad (`127.0.0.1`). Entries are normalised the way the proxy sees a request's host: names are lowercased, a Unicode name becomes its punycode form (`bücher.de` matches as `xn--bcher-kva.de`), and IPv6 is bracketed (`::1` is `[::1]`). Anything else makes the constructor throw `InvalidConfiguration` naming the entry's index (`sandbox.allowedDomains[2]`), not its value: `*`, `*.`, a URL, a port, `*.` before an IP address, and entries the proxy would read as another host. A name must read back as written, as given or as its Unicode form (compared in Unicode NFC, so an accent written decomposed, such as `u` plus a combining diaeresis, counts as the composed `ü`): `%` (`ex%61mple.com`), whitespace, characters the parser drops, such as a soft hyphen, and characters it maps to others, such as fullwidth letters (`ｅxample.com`), ideographic dots (`example。com`) or ligatures (`ﬁle.com`), are rejected, while valid internationalised names, including ones with a zero-width joiner or non-joiner, are kept. IPv4 shorthand (`0`, `127.1`, `0x7f.0.0.1`, `010.0.0.1`) is rejected too, and IPv6 must be a valid address.

- The proxy forwards plain HTTP requests and HTTPS `CONNECT` tunnels. For HTTPS it sees only the host name, not the URL, so allowing a host allows every path on it.
- A tool that ignores the proxy variables gets no network at all: there is no route out except the proxy. This includes raw TCP, SSH (`git@github.com:...`) and DNS lookups. The proxy resolves names for the command.
- `LocalSandbox` runs the proxy in your process. On Linux it listens on a Unix socket, and a small Node bridge inside the sandbox relays a loopback port to it. On macOS it listens on a loopback port that the profile allows.
- `DockerSandbox` puts the container on an internal network whose only exit is a proxy sidecar container (always `node:24-slim`). `host.docker.internal` names your machine, if you list it.

## Keep secrets out of reach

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
- **`denyRead` applies to commands only.** Workspace's file tools (`read_file`, `edit_file`, `apply_patch`) run on the host and can read any file in the project, `.env` included. Turn off `read_file` or check paths in a `tool.before` hook if the model must not see such files. See [Workspace tools](../workspace-tools/index.md).
- **`LocalSandbox` rechecks for every command.** A `.env.local` that appears after the sandbox started is hidden from the next command.
- **`DockerSandbox` hides paths when it creates the container.** Mounts cannot change afterwards. If a denied path appears later, or a hidden file is replaced, every later `spawn()` rejects with `SandboxRestartRequired`. The model can cause this itself: `cp .env.example .env`, or `edit_file` rewriting `.env.example`. Because plugins hold the sandbox and `close()` is final, recovering means a new sandbox, new plugins and a new Controller. Create the `.env*` files your project needs before you start, or use `LocalSandbox`.
- **`DockerSandbox` mounts only the project**, so `denyRead` entries outside it have nothing to hide and are ignored.

## Keep git metadata out of reach

The project's git metadata names programs your own git runs later, outside the sandbox: hooks in `.git/hooks`, and `core.fsmonitor`, `core.hooksPath` or filters in `.git/config`. If a command could write them, your next `git status` would run its code on the host. So every sandbox keeps them as they are:

- When `<root>/.git` is a directory, `.git/hooks`, `.git/config` and `.git/info` are read-only, and `.git` itself is mounted in place so a command cannot rename or remove it and put its own in its place. The rest of `.git` stays writable, so `git add` and `git commit` work inside the sandbox. A command that tries `git config` or `git remote add` fails.
- When `<root>/.git` is a file (a git worktree or submodule), that file is read-only, so a command cannot point it at a git directory of its own.

Its limits:

- **What exists when protection is set up.** `LocalSandbox` checks before every command; `DockerSandbox` only when it creates the container. A repository a command creates (`git init`) is unprotected until the next command for `LocalSandbox`, and for the life of a `DockerSandbox`.
- **Only the top-level `.git`.** Nested repositories and submodule metadata in `.git/modules` are not covered.
- **Links.** If `hooks`, `config` or `info` is a link, its target is protected, but a command can replace the link itself.
- **A git directory outside the project** (a worktree's) is covered only by the usual rules: read-only for `LocalSandbox`, not mounted at all for `DockerSandbox`.
