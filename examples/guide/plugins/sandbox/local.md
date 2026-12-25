---
title: LocalSandbox
description: "Isolate each command with the operating system's own sandbox."
---

# LocalSandbox

`LocalSandbox` needs no container and starts fast. It works on Linux and macOS.

## How LocalSandbox isolates commands

`LocalSandbox` starts a new operating-system sandbox around every command. There is no long-running process to manage, and starting a command costs about as much as starting it without a sandbox.

On Linux, each command runs under bubblewrap with:

- **A read-only host.** The whole filesystem is mounted read-only. The project directory is mounted read-write, and so is the sandbox's private temporary directory. Commands can still *read* most of the host, including your home directory, except the paths listed in [Keep secrets out of reach](access.md#keep-secrets-out-of-reach).
- **No network.** The command gets its own network namespace with only loopback. Without a network there is no DNS either. See [Allow network access to some hosts](access.md#allow-network-access-to-some-hosts).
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
