import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants as fileConstants, existsSync, lstatSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { baseEnvironment } from "./env.js";
import { invalidConfiguration, sandboxClosed } from "./errors.js";
import { checkDirectory, checkProgram, commandDirectory, DEFAULT_DENY_READ, domainRules, gitMetadata, hiddenPaths, hostPaths, isInside, PERMISSION_ERRORS, stringList } from "./options.js";
import { startProxy } from "./proxy.js";
import type { Sandbox, SandboxExit, SandboxProcess, SandboxSpawnOptions } from "./types.js";

export interface LocalSandboxOptions {
  /** The project directory. Commands may write only here and in the sandbox's own temporary directory (and the host's package caches with `writableCaches`). */
  root: string;
  /** Hosts commands may reach through the sandbox's HTTP proxy; `*.example.com` matches subdomains, `*` every host on the public internet. None by default, so no network. */
  allowedDomains?: readonly string[];
  /** Hosts commands may not reach although `allowedDomains` matches them; `*.example.com` matches subdomains. */
  deniedDomains?: readonly string[];
  /** Files and directories hidden from commands, added to the defaults. Relative paths start at root. */
  denyRead?: readonly string[];
  /** Lets commands write the host's package caches in the home directory (`~/.npm`, `~/.cache`, ...) that exist, where they can plant code the host runs later. Default false: commands get their own caches in the sandbox's temporary directory and the home directory stays read-only. */
  writableCaches?: boolean;
}

interface Started {
  /** The sandbox's own temporary directory on the host, seen by commands as `/tmp` (and, on Linux, at the host's temporary directory). */
  temporary: string;
  proxy?: Proxy;
  release(): void;
}

interface Proxy {
  /** The proxy's Unix socket on Linux, or its loopback port on macOS. */
  address: string | number;
  /** The directory holding the Linux socket, the only part of the host's temporary directory commands see. */
  directory?: string;
  release(): void;
}

const BWRAP = "bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
// Searched before the host PATH, which may hold directories a command can write (`<root>/node_modules/.bin`).
const SYSTEM_DIRECTORIES = ["/usr/bin", "/bin", "/usr/local/bin"];
// bwrap starts with no environment, so nothing from the command's env (PATH, LD_PRELOAD) reaches it on the host;
// the command's env is set inside with --setenv.
const LAUNCHER_ENV = {};
// bwrap reads its options, NUL-separated, from this descriptor, so env values stay out of the host's process list.
// The command itself must stay on the command line.
const ARGUMENTS_FD = 3;
const TMP = "/tmp";
const TEMPORARY_PREFIX = "beavory-sandbox-";
// Linux paths hidden from commands (directories emptied, files replaced by /dev/null). /run and /mnt/wsl are emptied whole:
// host daemons (container engines, D-Bus, ssh-agent, systemd-resolved, which would resolve names for a command without
// network, WSL interop, Docker Desktop) keep sockets there and may add new ones while a command runs. Docker's socket
// is listed for the target of a link there; WSLg holds the host's display and audio sockets.
const MASKED_PATHS = ["/run", "/var/run", "/mnt/wsl", "/mnt/wslg", "/run/docker.sock", "/var/run/docker.sock"];
// Put back into the emptied directories when present: files /etc/resolv.conf may link to, and NixOS's system profile
// and setuid wrappers. A directory is put back only if it holds no socket when the command starts.
const KEPT_PATHS = [
  "/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/resolv.conf", "/run/resolvconf/resolv.conf",
  "/run/NetworkManager/resolv.conf", "/mnt/wsl/resolv.conf", "/run/current-system", "/run/wrappers",
];
// Package manager caches in the home directory, writable with writableCaches. pnpm's store only:
// ~/.local/share/pnpm is usually PNPM_HOME, on the host's PATH, where a command could plant programs the host runs.
const WRITABLE_CACHES = ["~/.npm", "~/.cache", "~/.local/share/pnpm/store", "~/.cargo/registry", "~/go/pkg"];
// Without writableCaches, package managers get their caches here, under the sandbox's temporary directory, by these variables.
// Not CARGO_HOME: it also holds cargo's configuration and installed programs, which commands would lose.
const CACHE_DIRECTORY = ".caches";
const CACHE_VARIABLES = {
  npm_config_cache: "npm", XDG_CACHE_HOME: "xdg-cache", XDG_DATA_HOME: "xdg-data", PIP_CACHE_DIR: "pip",
  GOCACHE: "go-build", GOMODCACHE: "go-mod", COREPACK_HOME: "corepack",
};
const LOOPBACK = "127.0.0.1";
const PROXY_DIRECTORY_PREFIX = "beavory-proxy-";
const PROXY_SOCKET = "proxy.sock";
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
const BRIDGE_SOCKET = "BEAVORY_SANDBOX_SOCKET";
const BRIDGE_FILE = "BEAVORY_SANDBOX_FILE";
const BRIDGE_ARGS = "BEAVORY_SANDBOX_ARGS";
const COMMAND_NOT_FOUND = 127;
// Runs the command through the shell's exec, so a program missing from PATH exits 127 as it does in a shell.
const EXEC_WRAPPER = ["/bin/sh", "-c", 'exec "$@"', "sh"] as const;
const SIGNAL_EXIT_BASE = 128;
const FORCE_KILL = "SIGKILL";
// chmod -R does not follow links it meets (GNU, BSD and uutils alike; not every version accepts -P to say so).
const UNLOCK_ARGS = ["-R", "u+rwX", "--"];
const UNLOCK_TIMEOUT_MS = 30_000;
const NO_SUCH_PROCESS = "ESRCH";
const GIT_PARAMETER = "GIT";

// Runs inside the Linux sandbox, which has only loopback: it relays a local port to the host proxy's
// Unix socket, then runs the command with that port as its proxy.
const BRIDGE = `
const net = require("node:net"), { spawn } = require("node:child_process"), { constants } = require("node:os");
const { ${BRIDGE_SOCKET}: socket, ${BRIDGE_FILE}: file, ${BRIDGE_ARGS}: args, ...env } = process.env;
const server = net.createServer((client) => {
  const upstream = net.connect(socket);
  client.pipe(upstream).pipe(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
});
server.listen(0, "${LOOPBACK}", () => {
  const proxy = "http://${LOOPBACK}:" + server.address().port;
  for (const name of ${JSON.stringify(PROXY_VARIABLES)}) env[name] = proxy;
  spawn(file, JSON.parse(args), { stdio: "inherit", env })
    .on("error", (error) => {
      process.stderr.write(error.message + "\\n");
      process.exit(${COMMAND_NOT_FOUND});
    })
    .on("exit", (code, signal) => process.exit(code ?? ${SIGNAL_EXIT_BASE} + (constants.signals[signal] ?? 0)));
});`;

/** The absolute path of `name` in the system directories, then the host's PATH, skipping relative entries and entries inside `excluded`. */
export function findExecutable(name: string, excluded: readonly string[]): string | undefined {
  const inside = (directory: string) => excluded.some((parent) => isInside(parent, directory));
  for (const directory of [...SYSTEM_DIRECTORIES, ...(process.env.PATH ?? "").split(delimiter)]) {
    if (!isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    try {
      if (inside(realpathSync(directory))) continue;
      accessSync(candidate, fileConstants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return undefined;
}

/** The bubblewrap options that pin root's `.git` directory in place (a mount point cannot be renamed or removed) and keep its hooks, config and info, or a `.git` file, read-only. */
export function gitOptions(root: string): string[] {
  const { pinned, readOnly } = gitMetadata(root);
  return [...pinned.flatMap((path) => ["--bind", path, path]), ...readOnly.flatMap(({ path }) => ["--ro-bind", path, path])];
}

/** The macOS profile rules, and their parameters, that keep the same git metadata as `gitOptions` from being written, renamed or removed. */
export function gitProfile(root: string): { parameters: Record<string, string>; rules: string[] } {
  const { pinned, readOnly } = gitMetadata(root);
  const paths = [...pinned.map((path) => ({ path, directory: false })), ...readOnly];
  if (!paths.length) return { parameters: {}, rules: [] };
  const filters = paths.map(({ directory }, index) => `(${directory ? "subpath" : "literal"} (param "${GIT_PARAMETER}${index}"))`);
  return {
    parameters: Object.fromEntries(paths.map(({ path }, index) => [`${GIT_PARAMETER}${index}`, path])),
    rules: [`(deny file-write* ${filters.join(" ")})`],
  };
}

/** The bubblewrap options that put `path` back as it is on the host: a link as the same link, a file or a socket-free directory read-only. */
function keep(path: string): string[] {
  let stats;
  try {
    stats = lstatSync(path);
  } catch {
    return [];
  }
  if (stats.isSymbolicLink()) return ["--symlink", readlinkSync(path), path];
  if (stats.isFile()) return ["--ro-bind", path, path];
  if (!stats.isDirectory()) return [];
  try {
    // Without following links; an unreadable directory might hold a socket, so it stays hidden.
    if (readdirSync(path, { withFileTypes: true, recursive: true }).some((entry) => entry.isSocket())) return [];
  } catch {
    return [];
  }
  return ["--ro-bind", path, path];
}

/**
 * Removes `directory`. When a command made parts of it unwritable (Go's module cache, `chmod 000`), gives the owner
 * every right in it and tries again. That chmod runs under `launcher` with only `directory` writable: a command that
 * is still running may swap a directory for a link to the host's while it runs.
 */
function removeDirectory(directory: string, launcher: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    if (!PERMISSION_ERRORS.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    const chmod = SYSTEM_DIRECTORIES.map((path) => join(path, "chmod")).find((path) => existsSync(path));
    if (chmod === undefined) throw error;
    const unlock = [chmod, ...UNLOCK_ARGS, directory];
    const args = process.platform === "linux"
      ? ["--ro-bind", "/", "/", "--bind", directory, directory, "--unshare-all", "--die-with-parent", "--", ...unlock]
      : ["-p", '(version 1) (allow default) (deny file-write*) (allow file-write* (subpath (param "DIR")))', "-D", `DIR=${directory}`, ...unlock];
    spawnSync(launcher, args, { env: LAUNCHER_ENV, stdio: "ignore", timeout: UNLOCK_TIMEOUT_MS });
    rmSync(directory, { recursive: true, force: true });
  }
}

// Directories of open sandboxes and their launchers, removed by one exit listener if the host process exits before close().
const removedAtExit = new Map<string, string>();
let exitListener = false;

/** Removes `directory` when the host process exits, unless the returned function removes it first. */
function removeOnExit(directory: string, launcher: string): () => void {
  if (!exitListener) {
    exitListener = true;
    process.once("exit", () => {
      for (const [path, pathLauncher] of removedAtExit) {
        try {
          removeDirectory(path, pathLauncher);
        } catch {
          // The process is exiting; nothing could handle the error.
        }
      }
    });
  }
  removedAtExit.set(directory, launcher);
  return () => {
    removeDirectory(directory, launcher);
    removedAtExit.delete(directory);
  };
}

/** Runs commands under the operating system's sandbox (Linux bubblewrap, macOS `sandbox-exec`): writes only to root, the sandbox's temporary directory and the package caches, no network but allowed domains, and denied paths hidden. */
export class LocalSandbox implements Sandbox {
  readonly isolation = "process" as const;
  readonly location = "local" as const;
  readonly root: string;
  readonly hostRoot: string;
  readonly #temporary: string;
  readonly #launcher: string;
  readonly #domains: ReturnType<typeof domainRules>;
  readonly #denyRead: readonly string[];
  readonly #writableCaches: boolean;
  readonly #running = new Set<SandboxProcess>();
  #started?: Promise<Started>;
  #closed = false;

  constructor(options: LocalSandboxOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      invalidConfiguration("LocalSandbox options must be an object");
    const { root, allowedDomains, deniedDomains, denyRead, writableCaches = false } = options;
    if (typeof root !== "string" || !root.trim()) invalidConfiguration("LocalSandbox needs root, the project directory");
    this.#domains = domainRules(allowedDomains, deniedDomains);
    this.#denyRead = [...DEFAULT_DENY_READ, ...stringList(denyRead, "denyRead")];
    if (typeof writableCaches !== "boolean") invalidConfiguration("sandbox.writableCaches must be a boolean");
    this.#writableCaches = writableCaches;
    if (process.platform !== "linux" && process.platform !== "darwin")
      invalidConfiguration("LocalSandbox runs on Linux and macOS only; use a container sandbox elsewhere");
    try {
      this.root = this.hostRoot = realpathSync(root);
    } catch (error) {
      invalidConfiguration(`LocalSandbox root ${root} must be an existing directory`, error);
    }
    this.#temporary = realpathSync(tmpdir());
    if (process.platform === "linux") {
      const writable = [this.root, this.#temporary, ...(writableCaches ? hostPaths(this.root, WRITABLE_CACHES).map(({ path }) => path) : [])];
      const bwrap = findExecutable(BWRAP, writable);
      const probe = bwrap === undefined ? undefined
        : spawnSync(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"], { encoding: "utf8", env: LAUNCHER_ENV });
      if (bwrap === undefined || probe?.status !== 0)
        invalidConfiguration(`LocalSandbox needs bubblewrap (bwrap) with user namespaces: ${probe?.error?.message ?? probe?.stderr.trim() ?? "not found"}`);
      this.#launcher = bwrap;
    } else {
      if (!existsSync(SANDBOX_EXEC)) invalidConfiguration(`LocalSandbox needs ${SANDBOX_EXEC}`);
      this.#launcher = SANDBOX_EXEC;
    }
  }

  start(): Promise<void> {
    return this.#start().then(() => undefined);
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    if (this.#closed) throw sandboxClosed();
    checkProgram(file);
    const cwd = commandDirectory(this.root, options.cwd);
    checkDirectory(this.root, cwd, options.cwd);
    const started = await this.#start();
    if (this.#closed) throw sandboxClosed();
    const command = this.#wrap(file, options.args ?? [], cwd, { ...baseEnvironment(), ...this.#caches(started.temporary), ...options.env }, started);
    const { options: launcherOptions } = command;
    // NUL would split an option and inject others through the descriptor.
    if (launcherOptions?.some((option) => option.includes("\0"))) invalidConfiguration("spawn env must not contain NUL bytes");
    // Detached: the command leads its own process group, so kill() reaches everything it started.
    const child = spawn(this.#launcher, command.args, {
      cwd, env: command.env, detached: true, stdio: launcherOptions === undefined ? "pipe" : ["pipe", "pipe", "pipe", "pipe"],
    });
    if (launcherOptions !== undefined) {
      const optionsPipe = child.stdio[ARGUMENTS_FD] as Writable;
      // A launcher that dies before reading reports through its exit; the write error adds nothing.
      optionsPipe.on("error", () => undefined);
      optionsPipe.end(launcherOptions.map((option) => `${option}\0`).join(""));
    }
    await once(child, "spawn");
    const handle = this.#track(child);
    // close() may have run while the child started; it must not outlive the sandbox.
    if (this.#closed) {
      await handle.kill();
      throw sandboxClosed();
    }
    return handle;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#running].map((child) => child.kill()));
    const started = await this.#started?.catch(() => undefined);
    this.#started = undefined;
    started?.release();
  }

  #start(): Promise<Started> {
    if (this.#closed) return Promise.reject(sandboxClosed());
    return this.#started ??= this.#open().catch((error: unknown) => {
      this.#started = undefined;
      throw error;
    });
  }

  async #open(): Promise<Started> {
    // mkdtemp creates it with mode 0700.
    const temporary = mkdtempSync(join(this.#temporary, TEMPORARY_PREFIX));
    const removeTemporary = removeOnExit(temporary, this.#launcher);
    try {
      const proxy = await this.#listen();
      return {
        temporary, ...(proxy ? { proxy } : {}), release: () => {
          proxy?.release();
          removeTemporary();
        }
      };
    } catch (error) {
      removeTemporary();
      throw error;
    }
  }

  /** The variables that move package caches into the sandbox's temporary directory, as commands see it; none with writableCaches. */
  #caches(temporary: string): Record<string, string> {
    if (this.#writableCaches) return {};
    // On Linux commands see the temporary directory at the host's temporary directory path.
    const directory = join(process.platform === "linux" ? this.#temporary : temporary, CACHE_DIRECTORY);
    return Object.fromEntries(Object.entries(CACHE_VARIABLES).map(([name, path]) => [name, join(directory, path)]));
  }

  async #listen(): Promise<Proxy | undefined> {
    if (!this.#domains.allowed.length) return undefined;
    const server = startProxy(this.#domains.allowed, this.#domains.denied);
    const stop = () => {
      server.closeAllConnections();
      server.close();
    };
    if (process.platform !== "linux") {
      server.listen(0, LOOPBACK);
      await once(server, "listening");
      return { address: (server.address() as { port: number }).port, release: stop };
    }
    const directory = mkdtempSync(join(this.#temporary, PROXY_DIRECTORY_PREFIX));
    const remove = removeOnExit(directory, this.#launcher);
    const release = () => {
      stop();
      remove();
    };
    const socket = join(directory, PROXY_SOCKET);
    server.listen(socket);
    try {
      await once(server, "listening");
    } catch (error) {
      release();
      throw error;
    }
    return { address: socket, directory, release };
  }

  #track(child: ChildProcess): SandboxProcess {
    const pid = child.pid!;
    const exited = new Promise<SandboxExit>((done) => child.once("exit", (exitCode, signal) =>
      done({ exitCode: signal === null ? exitCode : SIGNAL_EXIT_BASE + constants.signals[signal], signal: null })));
    const handle: SandboxProcess = {
      stdin: Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      stdout: Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(child.stderr!) as ReadableStream<Uint8Array>,
      exited,
      kill: async () => {
        try {
          process.kill(-pid, FORCE_KILL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== NO_SUCH_PROCESS) throw error;
        }
        await exited;
      },
    };
    // shortcut: on macOS, background processes that outlive their group leader escape close(); hold the group id if that matters.
    this.#running.add(handle);
    void exited.then(() => this.#running.delete(handle));
    return handle;
  }

  /** The launcher's arguments, environment and (Linux) options for the descriptor; the command runs with exactly `env`. */
  #wrap(file: string, args: readonly string[], cwd: string, env: Record<string, string>, { temporary, proxy }: Started): { args: string[]; env: Record<string, string>; options?: string[] } {
    // Resolved per command so files and sockets created since the last command are covered.
    const hidden = hiddenPaths(this.root, this.#denyRead);
    const caches = this.#writableCaches ? hostPaths(this.root, WRITABLE_CACHES).filter(({ directory }) => directory) : [];
    if (process.platform === "linux") {
      const masked = [...new Map(hostPaths("/", MASKED_PATHS).map((entry) => [entry.path, entry])).values()];
      const emptied = masked.filter(({ directory }) => directory).map(({ path }) => `${path}/`);
      const hide = ({ path, directory }: { path: string; directory: boolean }) => directory ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path];
      // The host's temporary directory shows only this sandbox's, so other sandboxes' files and host sockets there stay out of reach.
      const temporaryPaths = new Set([...hostPaths("/", [TMP]).map(({ path }) => path), this.#temporary]);
      // Through the shell's exec with or without the proxy bridge, so a missing program exits 127 and env reaches it the same way.
      const [program, ...programArgs] = [...EXEC_WRAPPER, file, ...args] as const;
      const variables = proxy === undefined ? env
        : { ...env, [BRIDGE_SOCKET]: String(proxy.address), [BRIDGE_FILE]: program, [BRIDGE_ARGS]: JSON.stringify(programArgs) };
      const options = [
        "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-net",
        "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
        ...masked.filter(({ path }) => !emptied.some((directory) => path.startsWith(directory))).flatMap(hide),
        ...KEPT_PATHS.flatMap(keep),
        ...[...temporaryPaths].flatMap((path) => ["--bind", temporary, path]),
        "--bind", this.root, this.root,
        ...caches.flatMap(({ path }) => ["--bind", path, path]),
        ...gitOptions(this.root),
        ...(proxy?.directory === undefined ? [] : ["--ro-bind", proxy.directory, proxy.directory]),
        ...hidden.flatMap(hide),
        ...Object.entries(variables).flatMap(([name, value]) => ["--setenv", name, value]),
        "--chdir", cwd,
      ];
      const command = proxy === undefined ? [program, ...programArgs] : [process.execPath, "-e", BRIDGE];
      return { args: ["--args", String(ARGUMENTS_FD), "--", ...command], env: LAUNCHER_ENV, options };
    }
    // shortcut: macOS profile (and the cache variables there) is untested in CI, and /tmp stays the host's (read-only) since sandbox-exec cannot remap it; verify on a Mac before relying on it.
    const git = gitProfile(this.root);
    const parameters = {
      ROOT: this.root, TMP: temporary, ...git.parameters,
      ...Object.fromEntries(caches.map(({ path }, index) => [`CACHE${index}`, path])),
      ...Object.fromEntries(hidden.map(({ path }, index) => [`DENY${index}`, path])),
    };
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      '(allow file-write* (subpath (param "ROOT")) (subpath (param "TMP")) (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))',
      ...caches.map((_, index) => `(allow file-write* (subpath (param "CACHE${index}")))`),
      ...git.rules,
      // Last, so denied paths inside root or a cache win.
      ...hidden.map((_, index) => `(deny file-read* file-write* (subpath (param "DENY${index}")))`),
      "(deny network*)",
      ...(proxy === undefined ? [] : [`(allow network-outbound (remote ip "localhost:${proxy.address}"))`]),
    ].join("\n");
    const proxied = proxy === undefined ? {} : Object.fromEntries(PROXY_VARIABLES.map((name) => [name, `http://${LOOPBACK}:${proxy.address}`]));
    // sandbox-exec is absolute and SIP strips DYLD_* from it, so the command's env can be its own.
    return {
      args: ["-p", profile, ...Object.entries(parameters).flatMap(([name, value]) => ["-D", `${name}=${value}`]), ...EXEC_WRAPPER, file, ...args],
      env: { ...env, TMPDIR: temporary, ...proxied },
    };
  }
}
