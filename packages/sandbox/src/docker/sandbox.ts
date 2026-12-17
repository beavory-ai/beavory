import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { extname, isAbsolute, posix, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { invalidConfiguration, restartRequired, sandboxClosed, sandboxUnavailable } from "../errors.js";
import { DEFAULT_DENY_READ, hiddenPaths, stringList } from "../options.js";
import type { Sandbox, SandboxExit, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import { Engine } from "./engine.js";
import { demux } from "./stream.js";

export interface DockerSandboxOptions {
  /** The project directory on the host, bind-mounted read-write into the container. */
  root: string;
  /** The container image; it needs `sh`. Default `node:24-slim`. */
  image?: string;
  /** Hosts commands may reach through a proxy container; `*.example.com` matches subdomains. None by default, so no network. */
  allowedDomains?: readonly string[];
  /** Files and directories under root hidden from commands, added to the defaults. Relative paths start at root. */
  denyRead?: readonly string[];
  /** Container memory limit in bytes. Default 1 GiB. */
  memoryBytes?: number;
  /** Most processes the container may run at once. Default 512. */
  pidsLimit?: number;
  /** Unix socket path or Windows named pipe; default /var/run/docker.sock, or //./pipe/docker_engine on Windows. */
  socketPath?: string;
}

interface Hidden {
  path: string;
  directory: boolean;
  /** The path as commands see it. */
  target: string;
}

const DEFAULT_IMAGE = "node:24-slim";
const DEFAULT_MEMORY_BYTES = 1024 ** 3;
const DEFAULT_PIDS_LIMIT = 512;
const DEFAULT_SOCKET = "/var/run/docker.sock";
const WINDOWS_SOCKET = "//./pipe/docker_engine";
const WINDOWS_ROOT = "/workspace";
const LABEL = "tessar.sandbox";
const NETWORK_PREFIX = "tessar-sandbox-";
const PING_TIMEOUT_MS = 3_000;
const PING_REPLY = "OK";
const KEEP_ALIVE = ["sleep", "infinity"];
const NO_NETWORK = "none";
const DEFAULT_BRIDGE = "bridge";
const NO_NEW_PRIVILEGES = "no-new-privileges";
// Bound read-only over a denied file: reads see an empty file.
const EMPTY_FILE = "/dev/null";
// The proxy runs startProxy from the module beside this one: .js when built, .ts when tests run the source.
// shortcut: a bundler that inlines this package drops proxy.js; ship it beside the bundle if allowedDomains is used.
const PROXY_MODULE = new URL(`../proxy${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
// Always this image, so the proxy has a Node that strips types whatever image commands use.
const PROXY_IMAGE = DEFAULT_IMAGE;
const PROXY_PORT = 3128;
const PROXY_DOMAINS = "TESSAR_ALLOWED_DOMAINS";
const PROXY_READY = "TESSAR_PROXY_READY";
const PROXY_READY_TIMEOUT_MS = 10_000;
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
// Lets allowedDomains name the host on Linux engines too; Docker Desktop defines it already.
const HOST_GATEWAY = "host.docker.internal:host-gateway";
const POLL_MS = 50;
// runc starts every exec in its own session, so the wrapper's pid is the group kill() signals.
// shortcut: pid files stay in the container's /tmp until close(); a command that deletes its own escapes kill() until then.
const PID_DIRECTORY = "/tmp";
const WRAPPER = 'echo $$ > "$1" && shift && exec "$@"';
// Waits briefly for the pid file of a command killed right after it started.
const PID_WAIT_TRIES = 50;
const PID_WAIT_SECONDS = 0.1;
const KILL_SCRIPT = `i=0; while [ ! -s "$0" ] && [ $i -lt ${PID_WAIT_TRIES} ]; do sleep ${PID_WAIT_SECONDS}; i=$((i + 1)); done; kill -9 -"$(cat "$0")"`;

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) invalidConfiguration(`DockerSandbox ${name} must be a positive integer`);
  return value;
}

function nonEmptyString(value: string | undefined, fallback: string, name: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) invalidConfiguration(`DockerSandbox ${name} must be a non-empty string`);
  return value;
}

/** Runs commands in one long-lived Docker container per sandbox, reached through the Docker Engine API: root mounted read-write, no network but allowed domains, denied paths hidden. */
export class DockerSandbox implements Sandbox {
  readonly isolation = "container" as const;
  readonly location = "local" as const;
  readonly root: string;
  readonly hostRoot: string;
  readonly #engine: Engine;
  readonly #image: string;
  readonly #memoryBytes: number;
  readonly #pidsLimit: number;
  readonly #allowedDomains: readonly string[];
  readonly #denyRead: readonly string[];
  readonly #id = randomUUID();
  readonly #running = new Set<SandboxProcess>();
  /** Host paths hidden when the container was created. */
  #masked = new Set<string>();
  #started?: Promise<string>;
  #closing?: Promise<void>;
  #closed = false;

  constructor(options: DockerSandboxOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      invalidConfiguration("DockerSandbox options must be an object");
    const { root, image, allowedDomains, denyRead, memoryBytes, pidsLimit, socketPath } = options;
    if (typeof root !== "string" || !root.trim()) invalidConfiguration("DockerSandbox needs root, the project directory");
    this.#image = nonEmptyString(image, DEFAULT_IMAGE, "image");
    this.#memoryBytes = positiveInteger(memoryBytes, DEFAULT_MEMORY_BYTES, "memoryBytes");
    this.#pidsLimit = positiveInteger(pidsLimit, DEFAULT_PIDS_LIMIT, "pidsLimit");
    this.#engine = new Engine(nonEmptyString(socketPath, process.platform === "win32" ? WINDOWS_SOCKET : DEFAULT_SOCKET, "socketPath"));
    this.#allowedDomains = stringList(allowedDomains, "allowedDomains").map((domain) => domain.toLowerCase());
    this.#denyRead = [...DEFAULT_DENY_READ, ...stringList(denyRead, "denyRead")];
    try {
      this.hostRoot = realpathSync(root);
    } catch (error) {
      invalidConfiguration(`DockerSandbox root ${root} must be an existing directory`, error);
    }
    // Windows paths mean nothing in a Linux container.
    this.root = process.platform === "win32" ? WINDOWS_ROOT : this.hostRoot;
  }

  start(): Promise<void> {
    return this.#start().then(() => undefined);
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    const container = await this.#start();
    if (this.#closed) throw sandboxClosed();
    // Mounts are fixed when the container is created.
    const late = this.#hidden().find(({ path }) => !this.#masked.has(path));
    if (late) throw restartRequired(late.target);
    const pidFile = posix.join(PID_DIRECTORY, `.tessar-${randomUUID()}.pid`);
    let handle: SandboxProcess;
    try {
      const exec = await this.#exec(container, ["sh", "-c", WRAPPER, "sh", pidFile, file, ...(options.args ?? [])], posix.resolve(this.root, options.cwd ?? "."), options.env);
      handle = this.#track(container, exec.id, exec.socket, pidFile);
    } catch (error) {
      // close() removed the container while the exec started.
      throw this.#closed ? sandboxClosed() : error;
    }
    if (this.#closed) {
      await handle.kill();
      throw sandboxClosed();
    }
    return handle;
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.#closing ??= this.#close().catch((error: unknown) => {
      this.#closing = undefined;
      throw error;
    });
  }

  async #close(): Promise<void> {
    const started = await this.#started?.then(() => true, () => false);
    // Removing the container kills its processes, which ends their streams.
    if (started) await this.#remove();
    await Promise.all([...this.#running].map((child) => child.exited));
  }

  #start(): Promise<string> {
    if (this.#closed) return Promise.reject(sandboxClosed());
    return this.#started ??= this.#create().catch((error: unknown) => {
      this.#started = undefined;
      throw error;
    });
  }

  /** Creates and starts the container (and the proxy, if domains are allowed); returns the container id. */
  async #create(): Promise<string> {
    const engine = this.#engine;
    const ping = await engine.send("GET", "/_ping", undefined, PING_TIMEOUT_MS);
    if (ping.text !== PING_REPLY) throw sandboxUnavailable(`Docker Engine at ${engine.socketPath} is not ready: ${ping.status} ${ping.text}`);
    const labels = { [LABEL]: this.#id };
    try {
      await engine.pull(this.#image);
      let network = NO_NETWORK;
      let proxy: string[] = [];
      if (this.#allowedDomains.length) {
        network = `${NETWORK_PREFIX}${this.#id}`;
        await engine.call("POST", "/networks/create", { Name: network, Internal: true, Labels: labels });
        const address = await this.#startProxy(network, labels);
        proxy = PROXY_VARIABLES.map((name) => `${name}=${address}`);
      }
      const hidden = this.#hidden();
      this.#masked = new Set(hidden.map(({ path }) => path));
      const { Id } = await engine.call<{ Id: string }>("POST", "/containers/create", {
        Image: this.#image, Entrypoint: KEEP_ALIVE, Cmd: [], WorkingDir: this.root, Env: proxy, Labels: labels,
        // Files the commands create stay owned by the developer.
        ...(process.platform === "linux" ? { User: `${process.getuid!()}:${process.getgid!()}` } : {}),
        HostConfig: {
          Init: true, NetworkMode: network, Memory: this.#memoryBytes, PidsLimit: this.#pidsLimit, SecurityOpt: [NO_NEW_PRIVILEGES],
          Mounts: [
            { Type: "bind", Source: this.hostRoot, Target: this.root },
            ...hidden.map(({ directory, target }) => directory ? { Type: "tmpfs", Target: target } : { Type: "bind", Source: EMPTY_FILE, Target: target, ReadOnly: true }),
          ],
        },
      });
      await engine.call("POST", `/containers/${Id}/start`);
      return Id;
    } catch (error) {
      await this.#remove().catch(() => undefined);
      throw error;
    }
  }

  /** Starts the proxy container on the default bridge and `network`; returns its URL on `network`. */
  async #startProxy(network: string, labels: Record<string, string>): Promise<string> {
    const engine = this.#engine;
    if (PROXY_IMAGE !== this.#image) await engine.pull(PROXY_IMAGE);
    const script = `${readFileSync(PROXY_MODULE, "utf8")}
startProxy(JSON.parse(process.env.${PROXY_DOMAINS})).ref().listen(${PROXY_PORT}, () => console.log("${PROXY_READY}"));`;
    const { Id } = await engine.call<{ Id: string }>("POST", "/containers/create", {
      Image: PROXY_IMAGE, Entrypoint: ["node", "--input-type=module-typescript", "-e", script], Cmd: [],
      Env: [`${PROXY_DOMAINS}=${JSON.stringify(this.#allowedDomains)}`], Labels: labels,
      HostConfig: { Init: true, NetworkMode: DEFAULT_BRIDGE, ExtraHosts: [HOST_GATEWAY], SecurityOpt: [NO_NEW_PRIVILEGES] },
    });
    await engine.call("POST", `/networks/${network}/connect`, { Container: Id });
    await engine.call("POST", `/containers/${Id}/start`);
    for (const deadline = Date.now() + PROXY_READY_TIMEOUT_MS; ;) {
      const logs = await engine.send("GET", `/containers/${Id}/logs?stdout=true&stderr=true`);
      if (logs.text.includes(PROXY_READY)) break;
      if (Date.now() > deadline)
        throw sandboxUnavailable(`The Docker proxy container for allowedDomains did not start: ${logs.text.replace(/[\0-\x08]/g, "")}`);
      await sleep(POLL_MS);
    }
    const inspect = await engine.call<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>("GET", `/containers/${Id}/json`);
    return `http://${inspect.NetworkSettings.Networks[network]!.IPAddress}:${PROXY_PORT}`;
  }

  /** Removes every container and network carrying this sandbox's label. */
  async #remove(): Promise<void> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL}=${this.#id}`] }));
    const containers = await this.#engine.call<{ Id: string }[]>("GET", `/containers/json?all=true&filters=${filters}`);
    await Promise.all(containers.map(({ Id }) => this.#engine.remove(`/containers/${Id}?force=true`)));
    const networks = await this.#engine.call<{ Id: string }[]>("GET", `/networks?filters=${filters}`);
    await Promise.all(networks.map(({ Id }) => this.#engine.remove(`/networks/${Id}`)));
  }

  /** Existing denied paths under root; denied paths elsewhere are never mounted. */
  #hidden(): Hidden[] {
    return hiddenPaths(this.hostRoot, this.#denyRead).flatMap(({ path, directory }) => {
      const inner = relative(this.hostRoot, path);
      if (inner === ".." || inner.startsWith(`..${sep}`) || isAbsolute(inner)) return [];
      return [{ path, directory, target: posix.join(this.root, ...inner.split(sep)) }];
    });
  }

  async #exec(container: string, command: string[], cwd: string, env: Readonly<Record<string, string>> = {}): Promise<{ id: string; socket: Socket }> {
    const { Id } = await this.#engine.call<{ Id: string }>("POST", `/containers/${container}/exec`, {
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: command, WorkingDir: cwd,
      Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
    });
    return { id: Id, socket: await this.#engine.upgrade(`/exec/${Id}/start`, { Detach: false, Tty: false }) };
  }

  #track(container: string, id: string, socket: Socket, pidFile: string): SandboxProcess {
    const { stdout, stderr } = demux(socket);
    let ended = false;
    const exited = new Promise<void>((done) => socket.once("close", done)).then(() => this.#exitOf(id)).finally(() => ended = true);
    const handle: SandboxProcess = {
      stdin: new WritableStream<Uint8Array>({
        // An empty write would read as end of input on a named pipe (see Engine.closeWrite).
        write: (chunk) => chunk.length ? new Promise<void>((done, fail) => socket.write(chunk, (error) => error ? fail(error) : done())) : undefined,
        // The command reads end of input and its output keeps flowing.
        close: () => this.#engine.closeWrite(socket),
        abort: () => this.#engine.closeWrite(socket),
      }),
      stdout,
      stderr,
      exited,
      kill: async () => {
        if (!ended) {
          // The container may already be gone (close()); then the process is too.
          await this.#exec(container, ["sh", "-c", KILL_SCRIPT, pidFile], this.root).then(({ socket: killer }) => {
            killer.on("error", () => undefined).resume();
            return new Promise((done) => killer.once("close", done));
          }, () => undefined);
        }
        await exited;
      },
    };
    this.#running.add(handle);
    void exited.then(() => this.#running.delete(handle));
    return handle;
  }

  /** The exit of an exec whose output has ended; Docker may record it a moment later. */
  async #exitOf(id: string): Promise<SandboxExit> {
    for (; ;) {
      const exec = await this.#engine.call<{ Running: boolean; ExitCode: number | null }>("GET", `/exec/${id}/json`).catch(() => undefined);
      // Unknown when the engine is gone or the container was removed (close()).
      if (exec === undefined) return { exitCode: null, signal: null };
      if (!exec.Running) return { exitCode: exec.ExitCode, signal: null };
      await sleep(POLL_MS);
    }
  }
}
