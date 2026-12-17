import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { baseEnvironment } from "./env.js";
import { invalidConfiguration, sandboxClosed } from "./errors.js";
import { startProxy } from "./proxy.js";
import type { Sandbox, SandboxExit, SandboxProcess, SandboxSpawnOptions } from "./types.js";

export interface LocalSandboxOptions {
  /** The project directory. Commands may write only here and in the temporary directory. */
  root: string;
  /** Hosts commands may reach through the sandbox's HTTP proxy; `*.example.com` matches subdomains. None by default, so no network. */
  allowedDomains?: readonly string[];
  /** Files and directories hidden from commands, added to the defaults. Relative paths start at root. */
  denyRead?: readonly string[];
}

interface Proxy {
  /** The proxy's Unix socket on Linux, or its loopback port on macOS. */
  address: string | number;
  release(): void;
}

const DEFAULT_DENY_READ = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gcloud", "~/.kube", "~/.docker/config.json", "~/.npmrc", "~/.netrc"];
const ENV_FILE_PREFIX = ".env";
const BWRAP = "bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const LOOPBACK = "127.0.0.1";
const PROXY_DIRECTORY_PREFIX = "tessar-proxy-";
const PROXY_SOCKET = "proxy.sock";
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
const BRIDGE_SOCKET = "TESSAR_SANDBOX_SOCKET";
const BRIDGE_FILE = "TESSAR_SANDBOX_FILE";
const BRIDGE_ARGS = "TESSAR_SANDBOX_ARGS";
const COMMAND_NOT_FOUND = 127;
const FORCE_KILL = "SIGKILL";
const NO_SUCH_PROCESS = "ESRCH";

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
    .on("exit", (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));
});`;

function stringList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || item.includes("\0")))
    invalidConfiguration(`sandbox.${name} must be a list of non-empty strings`);
  return value;
}

/** Runs commands under the operating system's sandbox (Linux bubblewrap, macOS `sandbox-exec`): writes only to root and the temporary directory, no network but allowed domains, and denied paths hidden. */
export class LocalSandbox implements Sandbox {
  readonly isolation = "process" as const;
  readonly location = "local" as const;
  readonly root: string;
  readonly hostRoot: string;
  readonly #temporary: string;
  readonly #allowedDomains: readonly string[];
  readonly #denyRead: readonly string[];
  readonly #running = new Set<SandboxProcess>();
  #started?: Promise<Proxy | undefined>;
  #closed = false;

  constructor(options: LocalSandboxOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      invalidConfiguration("LocalSandbox options must be an object");
    const { root, allowedDomains, denyRead } = options;
    if (typeof root !== "string" || !root.trim()) invalidConfiguration("LocalSandbox needs root, the project directory");
    this.#allowedDomains = stringList(allowedDomains, "allowedDomains").map((domain) => domain.toLowerCase());
    this.#denyRead = [...DEFAULT_DENY_READ, ...stringList(denyRead, "denyRead")];
    if (process.platform === "linux") {
      const probe = spawnSync(BWRAP, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"], { encoding: "utf8" });
      if (probe.status !== 0)
        invalidConfiguration(`LocalSandbox needs bubblewrap (bwrap) with user namespaces: ${probe.error?.message ?? probe.stderr.trim()}`);
    } else if (process.platform === "darwin") {
      if (!existsSync(SANDBOX_EXEC)) invalidConfiguration(`LocalSandbox needs ${SANDBOX_EXEC}`);
    } else {
      invalidConfiguration("LocalSandbox runs on Linux and macOS only; use a container sandbox elsewhere");
    }
    try {
      this.root = this.hostRoot = realpathSync(root);
    } catch (error) {
      invalidConfiguration(`LocalSandbox root ${root} must be an existing directory`, error);
    }
    this.#temporary = realpathSync(tmpdir());
  }

  start(): Promise<void> {
    return this.#start().then(() => undefined);
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    const proxy = await this.#start();
    if (this.#closed) throw sandboxClosed();
    const cwd = resolve(this.root, options.cwd ?? ".");
    const command = this.#wrap(file, options.args ?? [], cwd, { ...baseEnvironment(), ...options.env }, proxy?.address);
    // Detached: the command leads its own process group, so kill() reaches everything it started.
    const child = spawn(command.file, command.args, { cwd, env: command.env, detached: true, stdio: "pipe" });
    await once(child, "spawn");
    return this.#track(child);
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#running].map((child) => child.kill()));
    const proxy = await this.#started?.catch(() => undefined);
    this.#started = undefined;
    proxy?.release();
  }

  #start(): Promise<Proxy | undefined> {
    if (this.#closed) return Promise.reject(sandboxClosed());
    return this.#started ??= this.#listen().catch((error: unknown) => {
      this.#started = undefined;
      throw error;
    });
  }

  async #listen(): Promise<Proxy | undefined> {
    if (!this.#allowedDomains.length) return undefined;
    const server = startProxy(this.#allowedDomains);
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
    const remove = () => rmSync(directory, { recursive: true, force: true });
    const release = () => {
      stop();
      remove();
      process.off("exit", remove);
    };
    process.once("exit", remove);
    const socket = join(directory, PROXY_SOCKET);
    server.listen(socket);
    try {
      await once(server, "listening");
    } catch (error) {
      release();
      throw error;
    }
    return { address: socket, release };
  }

  #track(child: ChildProcess): SandboxProcess {
    const pid = child.pid!;
    const exited = new Promise<SandboxExit>((done) => child.once("exit", (exitCode, signal) => done({ exitCode, signal })));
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

  /** Existing denied paths, resolved now so files created since the last command are covered. */
  #hidden(): { path: string; directory: boolean }[] {
    const paths = this.#denyRead.map((path) => path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : resolve(this.root, path));
    for (const name of readdirSync(this.root)) if (name.startsWith(ENV_FILE_PREFIX)) paths.push(join(this.root, name));
    return paths.filter((path) => existsSync(path)).map((path) => {
      const real = realpathSync(path);
      return { path: real, directory: statSync(real).isDirectory() };
    });
  }

  #wrap(file: string, args: readonly string[], cwd: string, env: Record<string, string>, proxy: string | number | undefined) {
    const hidden = this.#hidden();
    if (process.platform === "linux") {
      const prefix = [
        "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-net",
        "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
        "--bind", this.#temporary, this.#temporary, "--bind", this.root, this.root,
        ...hidden.flatMap(({ path, directory }) => directory ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]),
        "--chdir", cwd, "--",
      ];
      if (proxy === undefined) return { file: BWRAP, args: [...prefix, file, ...args], env };
      return {
        file: BWRAP,
        args: [...prefix, process.execPath, "-e", BRIDGE],
        env: { ...env, [BRIDGE_SOCKET]: String(proxy), [BRIDGE_FILE]: file, [BRIDGE_ARGS]: JSON.stringify(args) },
      };
    }
    // shortcut: macOS profile is untested in CI; verify on a Mac before relying on it.
    const parameters = { ROOT: this.root, TMP: this.#temporary, ...Object.fromEntries(hidden.map(({ path }, index) => [`DENY${index}`, path])) };
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      '(allow file-write* (subpath (param "ROOT")) (subpath (param "TMP")) (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))',
      ...hidden.map((_, index) => `(deny file-read* (subpath (param "DENY${index}")))`),
      "(deny network*)",
      ...(proxy === undefined ? [] : [`(allow network-outbound (remote ip "localhost:${proxy}"))`]),
    ].join("\n");
    const proxied = proxy === undefined ? {} : Object.fromEntries(PROXY_VARIABLES.map((name) => [name, `http://${LOOPBACK}:${proxy}`]));
    return {
      file: SANDBOX_EXEC,
      args: ["-p", profile, ...Object.entries(parameters).flatMap(([name, value]) => ["-D", `${name}=${value}`]), file, ...args],
      env: { ...env, ...proxied },
    };
  }
}
