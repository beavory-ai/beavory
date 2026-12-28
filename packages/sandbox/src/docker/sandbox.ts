import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { posix, relative, sep } from "node:path";
import { asUnavailable, engineFailed, invalidConfiguration, restartRequired, sandboxClosed, sandboxUnavailable } from "../errors.js";
import { checkProgram, commandDirectory, DEFAULT_DENY_READ, domainRules, gitMetadata, hiddenPaths, isInside, stringList } from "../options.js";
import type { Sandbox, SandboxFiles, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import { ContainerCommands } from "./commands.js";
import { Engine } from "./engine.js";
import { containerFiles } from "./files.js";
import { createNetwork, DEFAULT_IMAGE, NO_NETWORK, NO_NEW_PRIVILEGES, proxyEnvironment, startProxyContainer, startTethered, TETHERED } from "./network.js";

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

export const DEFAULT_MEMORY_BYTES = 1024 ** 3;
export const DEFAULT_PIDS_LIMIT = 512;
export const DEFAULT_SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const WINDOWS_ROOT = "/workspace";
const LABEL = "beavory.sandbox";
const NETWORK_PREFIX = "beavory-sandbox-";
const PING_TIMEOUT_MS = 3_000;
const PING_REPLY = "OK";
// Runs until its input ends, which this process holds open (see startTethered).
const KEEP_ALIVE = ["sh", "-c", "cat > /dev/null"];
// The host uid on Linux is usually not in the image, whose HOME (/) it cannot write; npm, pnpm and git need a writable one.
const USER_HOME = "HOME=/tmp";
// Bound read-only over a denied file: reads see an empty file.
const EMPTY_FILE = "/dev/null";
/** Changes when a path is replaced, which detaches a mask from it. */
function identity(path: string): string {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return "";
  }
}

export function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) invalidConfiguration(`sandbox.${name} must be a positive integer`);
  return value;
}

export function nonEmptyString(value: string | undefined, fallback: string, name: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) invalidConfiguration(`sandbox.${name} must be a non-empty string`);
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
  readonly files: SandboxFiles;
  readonly #commands: ContainerCommands;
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
    this.#engine = new Engine(nonEmptyString(socketPath, DEFAULT_SOCKET, "socketPath"));
    this.#domains = domainRules(allowedDomains, deniedDomains);
    this.#denyRead = [...DEFAULT_DENY_READ, ...stringList(denyRead, "denyRead")];
    try {
      this.hostRoot = realpathSync(root);
    } catch (error) {
      invalidConfiguration(`DockerSandbox root ${root} must be an existing directory`, error);
    }
    // Windows paths mean nothing in a Linux container.
    this.root = process.platform === "win32" ? WINDOWS_ROOT : this.hostRoot;
    this.#commands = new ContainerCommands({
      engine: this.#engine, root: this.root,
      // shortcut: only the command container is started again; with allowedDomains the proxy stays stopped until the sandbox is restarted.
      restart: (container) => startTethered(this.#engine, container).catch((cause: unknown) => {
        throw engineFailed(`The sandbox's container stopped and Docker could not start it again; restart the sandbox (close it and create a new one): ${cause instanceof Error ? cause.message : String(cause)}`, cause);
      }),
    });
    this.files = containerFiles(async (command, input) => this.#open((container) => this.#commands.run(container, command, input)));
  }

  start(): Promise<void> {
    return this.#start().then(() => undefined);
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    if (this.#closed) throw sandboxClosed();
    checkProgram(file);
    const cwd = commandDirectory(this.root, options.cwd, posix);
    const handle = await this.#open((container) => this.#commands.spawn(container, file, cwd, options));
    if (this.#closed) {
      await handle.kill();
      throw sandboxClosed();
    }
    return handle;
  }

  /** Runs `use` with the started container, unless a path that must stay hidden appeared since. */
  async #open<T>(use: (container: string) => Promise<T>): Promise<T> {
    const container = await this.#start();
    if (this.#closed) throw sandboxClosed();
    // Mounts are fixed when the container is created, and replacing a masked path on the host detaches its mask.
    const late = this.#hidden().find(({ path }) => this.#masked.get(path) !== identity(path));
    if (late) throw restartRequired(late.target);
    try {
      return await use(container);
    } catch (error) {
      // close() removed the container meanwhile.
      throw this.#closed ? sandboxClosed() : error;
    }
  }

  close(): Promise<void> {
    this.#closed = this.#commands.closed = true;
    return this.#closing ??= this.#close().catch((error: unknown) => {
      this.#closing = undefined;
      throw error;
    });
  }

  async #close(): Promise<void> {
    const started = await this.#started?.then(() => true, () => false);
    // Removing the container kills its processes, which ends their streams.
    if (started) await this.#remove();
    await Promise.all([...this.#commands.running].map((child) => child.exited));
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
        await createNetwork(engine, network, labels);
        const id = await startProxyContainer(engine, this.#domains, labels, { network });
        const { NetworkSettings } = await engine.call<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>("GET", `/containers/${id}/json`);
        proxy = proxyEnvironment(NetworkSettings.Networks[network]!.IPAddress);
      }
      const hidden = this.#hidden();
      const git = gitMetadata(this.hostRoot);
      this.#masked = new Map(hidden.map(({ path }) => [path, identity(path)]));
      const { Id } = await engine.call<{ Id: string }>("POST", "/containers/create", {
        Image: this.#image, Entrypoint: KEEP_ALIVE, Cmd: [], WorkingDir: this.root, Labels: labels, ...TETHERED,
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
      await startTethered(engine, Id);
      return Id;
    } catch (error) {
      await this.#remove().catch(() => undefined);
      throw asUnavailable(error);
    }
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
}
