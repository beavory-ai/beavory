import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type { Socket } from "node:net";
import { extname, posix, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { asUnavailable, engineFailed, invalidConfiguration, restartRequired, sandboxClosed, sandboxUnavailable, BeavorySandboxError } from "../errors.js";
import { checkProgram, commandDirectory, DEFAULT_DENY_READ, domainRules, gitMetadata, hiddenPaths, isInside, stringList } from "../options.js";
import type { Sandbox, SandboxExit, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import { Engine } from "./engine.js";
import { demux } from "./stream.js";

export interface DockerSandboxOptions {
  /** The project directory on the host, bind-mounted read-write into the container. */
  root: string;
  /** The container image; it needs `sh`. Default `node:24-slim`. */
  image?: string;
  /** Hosts commands may reach through a proxy container; `*.example.com` matches subdomains, `*` every host on the public internet. None by default, so no network. */
  allowedDomains?: readonly string[];
  /** Hosts commands may not reach although `allowedDomains` matches them; `*.example.com` matches subdomains. */
  deniedDomains?: readonly string[];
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
const LABEL = "beavory.sandbox";
const NETWORK_PREFIX = "beavory-sandbox-";
const PING_TIMEOUT_MS = 3_000;
const PING_REPLY = "OK";
const KEEP_ALIVE = ["sleep", "infinity"];
const NO_NETWORK = "none";
// No host address on the internal network's bridge: otherwise its gateway IP reaches every host service listening on all interfaces.
const NO_HOST_ADDRESS = { "com.docker.network.bridge.inhibit_ipv4": "true" };
const DEFAULT_BRIDGE = "bridge";
const NO_NEW_PRIVILEGES = "no-new-privileges";
// The host uid on Linux is usually not in the image, whose HOME (/) it cannot write; npm, pnpm and git need a writable one.
const USER_HOME = "HOME=/tmp";
// Docker answers an exec in a stopped container (after Docker Desktop restarts, say) with this status.
const CONFLICT = 409;
// Docker answers an exec in a container that no longer exists with this status.
const NOT_FOUND = 404;
// Bound read-only over a denied file: reads see an empty file.
const EMPTY_FILE = "/dev/null";
// The proxy runs startProxy from the module beside this one: .js when built, .ts when tests run the source.
// shortcut: a bundler that inlines this package drops proxy.js; ship it beside the bundle if allowedDomains is used.
const PROXY_MODULE = new URL(`../proxy${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
// Always this image, so the proxy has a Node that strips types whatever image commands use.
const PROXY_IMAGE = DEFAULT_IMAGE;
const PROXY_PORT = 3128;
const PROXY_ALLOWED = "BEAVORY_ALLOWED_DOMAINS";
const PROXY_DENIED = "BEAVORY_DENIED_DOMAINS";
const PROXY_READY = "BEAVORY_PROXY_READY";
const PROXY_READY_TIMEOUT_MS = 10_000;
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
// Lets allowedDomains name the host on Linux engines too; Docker Desktop defines it already.
const HOST_GATEWAY = "host.docker.internal:host-gateway";
const POLL_MS = 50;
// runc starts every exec in its own session, so the wrapper's pid is the group kill() signals.
const PID_DIRECTORY = "/tmp";
const WRAPPER = 'echo $$ > "$1" && shift && exec "$@"';
// Prints the real path of the directory $1 as commands see it, or fails when they cannot enter it.
const REAL_DIRECTORY = 'cd -- "$1" && pwd -P';
// Every process an exec starts inherits this variable; kill() also ends those that left the group (setsid, daemons).
// shortcut: a process that leaves the group and scrubs its environment, or makes it unreadable (prctl PR_SET_DUMPABLE 0), escapes kill() until close().
const EXEC_MARKER = "BEAVORY_EXEC";
const KILL_TRIES = 20;
const KILL_RETRY_SECONDS = 0.1;
// $1 is the marker, $2 the pid file (which the command may have deleted). Each pass retries the group too,
// in case the wrapper writes its pid file after the first pass; at least two passes run. It exits 1 when processes
// were still found in the last pass.
const KILL_SCRIPT = `marker="${EXEC_MARKER}=$1"
i=0; while [ $i -lt ${KILL_TRIES} ]; do
  found=; [ -s "$2" ] && kill -9 -"$(cat "$2")" 2>/dev/null && found=1
  for environ in /proc/[0-9]*/environ; do
    grep -qF "$marker" "$environ" 2>/dev/null || continue
    pid=\${environ#/proc/}; kill -9 "\${pid%/environ}" 2>/dev/null && found=1
  done
  [ -z "$found" ] && [ $i -gt 0 ] && exit 0; sleep ${KILL_RETRY_SECONDS}; i=$((i + 1))
done
exit 1`;
// Each kill() attempt waits this long for the kill exec and the command's exit.
const KILL_TIMEOUT_MS = 4_000;
// kill() rejects once the command outlives this many attempts.
const KILL_ATTEMPTS = 3;
// Between attempts, so a short engine hiccup does not use them all within milliseconds.
const KILL_PAUSE_MS = 500;
const SIGKILL_EXIT = 137;

/** Changes when a path is replaced, which detaches a mask from it. */
function identity(path: string): string {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return "";
  }
}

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
  readonly #domains: ReturnType<typeof domainRules>;
  readonly #denyRead: readonly string[];
  readonly #id = randomUUID();
  readonly #running = new Set<SandboxProcess>();
  /** Host paths hidden when the container was created, with their identity then. */
  #masked = new Map<string, string>();
  #started?: Promise<string>;
  #closing?: Promise<void>;
  #closed = false;

  constructor(options: DockerSandboxOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      invalidConfiguration("DockerSandbox options must be an object");
    const { root, image, allowedDomains, deniedDomains, denyRead, memoryBytes, pidsLimit, socketPath } = options;
    if (typeof root !== "string" || !root.trim()) invalidConfiguration("DockerSandbox needs root, the project directory");
    this.#image = nonEmptyString(image, DEFAULT_IMAGE, "image");
    this.#memoryBytes = positiveInteger(memoryBytes, DEFAULT_MEMORY_BYTES, "memoryBytes");
    this.#pidsLimit = positiveInteger(pidsLimit, DEFAULT_PIDS_LIMIT, "pidsLimit");
    this.#engine = new Engine(nonEmptyString(socketPath, process.platform === "win32" ? WINDOWS_SOCKET : DEFAULT_SOCKET, "socketPath"));
    this.#domains = domainRules(allowedDomains, deniedDomains);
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
    if (this.#closed) throw sandboxClosed();
    checkProgram(file);
    const cwd = commandDirectory(this.root, options.cwd, posix);
    const container = await this.#start();
    if (this.#closed) throw sandboxClosed();
    // Mounts are fixed when the container is created, and replacing a masked path on the host detaches its mask.
    const late = this.#hidden().find(({ path }) => this.#masked.get(path) !== identity(path));
    if (late) throw restartRequired(late.target);
    const marker = randomUUID();
    const pidFile = posix.join(PID_DIRECTORY, `.beavory-${marker}.pid`);
    let handle: SandboxProcess;
    try {
      if (options.cwd !== undefined) await this.#checkDirectory(container, cwd, options.cwd);
      const exec = await this.#exec(container, ["sh", "-c", WRAPPER, "sh", pidFile, file, ...(options.args ?? [])], cwd, { ...options.env, [EXEC_MARKER]: marker });
      handle = this.#track(container, exec.id, exec.socket, ["sh", "-c", KILL_SCRIPT, "sh", marker, pidFile]);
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
    const ping = await engine.send("GET", "/_ping", undefined, PING_TIMEOUT_MS).catch((error: unknown) => {
      throw asUnavailable(error);
    });
    if (ping.text !== PING_REPLY) throw sandboxUnavailable(`Docker Engine at ${engine.socketPath} is not ready: ${ping.status} ${ping.text}`);
    const labels = { [LABEL]: this.#id };
    try {
      await engine.pull(this.#image);
      let network = NO_NETWORK;
      let proxy: string[] = [];
      if (this.#domains.allowed.length) {
        network = `${NETWORK_PREFIX}${this.#id}`;
        await engine.call("POST", "/networks/create", { Name: network, Internal: true, Labels: labels, Options: NO_HOST_ADDRESS });
        const address = await this.#startProxy(network, labels);
        proxy = PROXY_VARIABLES.map((name) => `${name}=${address}`);
      }
      const hidden = this.#hidden();
      const git = gitMetadata(this.hostRoot);
      this.#masked = new Map(hidden.map(({ path }) => [path, identity(path)]));
      const { Id } = await engine.call<{ Id: string }>("POST", "/containers/create", {
        Image: this.#image, Entrypoint: KEEP_ALIVE, Cmd: [], WorkingDir: this.root, Labels: labels,
        // Files the commands create stay owned by the developer.
        ...(process.platform === "linux" ? { User: `${process.getuid!()}:${process.getgid!()}`, Env: [...proxy, USER_HOME] } : { Env: proxy }),
        HostConfig: {
          Init: true, NetworkMode: network, Memory: this.#memoryBytes, PidsLimit: this.#pidsLimit, SecurityOpt: [NO_NEW_PRIVILEGES],
          Mounts: [
            { Type: "bind", Source: this.hostRoot, Target: this.root },
            // A mount point cannot be renamed or removed, so commands cannot swap .git for their own.
            ...this.#inside(git.pinned.map((path) => ({ path, directory: true }))).map(({ path, target }) => ({ Type: "bind", Source: path, Target: target })),
            ...this.#inside(git.readOnly).map(({ path, target }) => ({ Type: "bind", Source: path, Target: target, ReadOnly: true })),
            ...hidden.map(({ directory, target }) => directory ? { Type: "tmpfs", Target: target } : { Type: "bind", Source: EMPTY_FILE, Target: target, ReadOnly: true }),
          ],
        },
      });
      await engine.call("POST", `/containers/${Id}/start`);
      return Id;
    } catch (error) {
      await this.#remove().catch(() => undefined);
      throw asUnavailable(error);
    }
  }

  /** Starts the proxy container on the default bridge and `network`; returns its URL on `network`. */
  async #startProxy(network: string, labels: Record<string, string>): Promise<string> {
    const engine = this.#engine;
    if (PROXY_IMAGE !== this.#image) await engine.pull(PROXY_IMAGE);
    const script = `${readFileSync(PROXY_MODULE, "utf8")}
startProxy(JSON.parse(process.env.${PROXY_ALLOWED}), JSON.parse(process.env.${PROXY_DENIED})).ref().listen(${PROXY_PORT}, () => console.log(${JSON.stringify([...PROXY_READY])}.join("")));`;
    // Built at run time above: a proxy that crashes prints its source, which must not read as ready.
    const { Id } = await engine.call<{ Id: string }>("POST", "/containers/create", {
      Image: PROXY_IMAGE, Entrypoint: ["node", "--input-type=module-typescript", "-e", script], Cmd: [],
      Env: [`${PROXY_ALLOWED}=${JSON.stringify(this.#domains.allowed)}`, `${PROXY_DENIED}=${JSON.stringify(this.#domains.denied)}`], Labels: labels,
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
    return this.#inside(hiddenPaths(this.hostRoot, this.#denyRead));
  }

  /** The paths under root, with the path commands see them at; paths elsewhere are never mounted. */
  #inside(paths: readonly { path: string; directory: boolean }[]): Hidden[] {
    return paths.flatMap(({ path, directory }) => {
      if (!isInside(this.hostRoot, path)) return [];
      return [{ path, directory, target: posix.join(this.root, ...relative(this.hostRoot, path).split(sep)) }];
    });
  }

  async #exec(container: string, command: string[], cwd: string, env: Readonly<Record<string, string>> = {}): Promise<{ id: string; socket: Socket }> {
    const create = () => this.#engine.call<{ Id: string }>("POST", `/containers/${container}/exec`, {
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: command, WorkingDir: cwd,
      Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
    });
    // shortcut: only the command container is started again; with allowedDomains the proxy stays stopped until the sandbox is restarted.
    const { Id } = await create().catch(async (error: unknown) => {
      if (!(error instanceof BeavorySandboxError) || error.details?.status !== CONFLICT) throw error;
      await this.#engine.call("POST", `/containers/${container}/start`).catch((cause: unknown) => {
        throw engineFailed(`The sandbox's container stopped and Docker could not start it again; restart the sandbox (close it and create a new one): ${cause instanceof Error ? cause.message : String(cause)}`, cause);
      });
      return create();
    });
    return { id: Id, socket: await this.#engine.upgrade(`/exec/${Id}/start`, { Detach: false, Tty: false }) };
  }

  /**
   * InvalidConfiguration unless commands can enter `cwd` and its real path stays inside root. Resolved in the container,
   * since links commands create there name container paths (and on Windows the host cannot read them at all).
   * shortcut: a command that swaps the directory for a link between this check and the exec starts outside root; it
   * could cd there anyway, so this keeps the contract for honest callers, not a boundary.
   */
  async #checkDirectory(container: string, cwd: string, given: string): Promise<void> {
    const { id, socket } = await this.#exec(container, ["sh", "-c", REAL_DIRECTORY, "sh", cwd], this.root);
    const { stdout, stderr } = demux(socket);
    const ended = new Promise<void>((done) => socket.once("close", done)).then(() => this.#exitOf(id));
    const [real, , exit] = await Promise.all([new Response(stdout).text(), new Response(stderr).text(), ended]);
    if (exit.exitCode === null) throw engineFailed(`Docker did not report whether spawn cwd ${given} is a directory`);
    if (exit.exitCode !== 0) invalidConfiguration(`spawn cwd ${given} must be an existing directory commands can enter`);
    // pwd ends its output with one newline.
    if (!isInside(this.root, real.slice(0, -1), posix)) invalidConfiguration(`spawn cwd ${given} must be inside root`);
  }

  #track(container: string, id: string, socket: Socket, killCommand: string[]): SandboxProcess {
    const { stdout, stderr } = demux(socket);
    const exited = new Promise<void>((done) => socket.once("close", done)).then(() => this.#exitOf(id));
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
      // Runs even after the command exited: processes it left in the background still carry its marker.
      kill: async () => {
        for (let attempt = 0; attempt < KILL_ATTEMPTS; attempt++) {
          if (attempt > 0) await sleep(KILL_PAUSE_MS, undefined, { ref: false });
          let killer: Socket | undefined;
          let abandoned = false;
          // Whether every process is gone: the kill script ended them all, or the container itself is gone (close() or
          // removed). Any other failure (engine restarting, 5xx, paused container) proves nothing, even if the command
          // exited: processes it left in the background may live.
          const killed = this.#exec(container, killCommand, this.root).then(async ({ id: killId, socket }) => {
            killer = socket;
            if (abandoned) socket.destroy();
            socket.on("error", () => undefined).resume();
            await new Promise<void>((done) => socket.once("close", done));
            return (await this.#exitOf(killId, () => abandoned)).exitCode === 0 || this.#closed;
          }, (error: unknown) => this.#closed || (error instanceof BeavorySandboxError && error.details?.status === NOT_FOUND));
          const gone = killed.then((ended) => ended && exited.then(() => true));
          if (await Promise.race([gone, sleep(KILL_TIMEOUT_MS, false, { ref: false })])) return;
          // A hung kill exec must not keep its engine connection.
          abandoned = true;
          killer?.destroy();
        }
        throw engineFailed("The command's processes outlived kill()", undefined, { attempts: KILL_ATTEMPTS });
      },
    };
    this.#running.add(handle);
    void exited.then(() => this.#running.delete(handle));
    return handle;
  }

  /** The exit of an exec whose output has ended; Docker may record it a moment later. Polls until then or `abandoned()`. */
  async #exitOf(id: string, abandoned = () => false): Promise<SandboxExit> {
    for (; ;) {
      const exec = await this.#engine.call<{ Running: boolean; ExitCode: number | null }>("GET", `/exec/${id}/json`).catch(() => undefined);
      // close() removed the container, killing the process; otherwise the engine is gone and the exit unknown.
      // shortcut: a dockerd restart with live-restore drops the attach connection and fails this call while the process
      // lives, so `exited` (and kill()) report it gone; telling those apart needs the container's process list after the restart.
      if (exec === undefined) return { exitCode: this.#closed ? SIGKILL_EXIT : null, signal: null };
      if (!exec.Running) return { exitCode: exec.ExitCode, signal: null };
      if (abandoned()) return { exitCode: null, signal: null };
      await sleep(POLL_MS);
    }
  }
}
