import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { posix, relative, sep } from "node:path";
import { asUnavailable, engineFailed, invalidConfiguration, restartRequired, sandboxClosed, sandboxUnavailable } from "../errors.js";
import { checkProgram, commandDirectory, DEFAULT_DENY_READ, gitMetadata, hiddenPaths, isInside, stringList } from "../options.js";
import type { Sandbox, SandboxFiles, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import { ContainerCommands } from "./commands.js";
import { containerFiles } from "./files.js";
import { IMAGE_PATH, prepareImage } from "./image.js";
import { createNetwork, NO_NETWORK, NO_NEW_PRIVILEGES, proxyEnvironment, startProxyContainer, startTethered, TETHERED } from "./network.js";
import type { ContainerSettings } from "./sandbox.js";

interface Hidden {
  path: string;
  directory: boolean;
  /** The path as commands see it. */
  target: string;
}

const WINDOWS_ROOT = "/workspace";
const LABEL = "beavory.sandbox";
const NETWORK_PREFIX = "beavory-sandbox-";
const PING_TIMEOUT_MS = 3_000;
const PING_REPLY = "OK";
// Runs until its input ends, which this process holds open (see startTethered).
const KEEP_ALIVE = ["sh", "-c", "cat > /dev/null"];
// The host uid on Linux is usually not in the image, whose home it cannot write; npm, pip and git need a writable one.
const USER_HOME = ["HOME=/tmp", "NPM_CONFIG_PREFIX=/tmp/.local", `PATH=/tmp/.local/bin:${IMAGE_PATH}`];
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

/** A container on a directory of this machine, for as long as this process runs: root mounted read-write, no network but allowed domains, denied paths hidden. */
export class ProjectSandbox implements Sandbox {
  readonly isolation = "container" as const;
  readonly location = "local" as const;
  readonly root: string;
  readonly hostRoot: string;
  readonly #settings: ContainerSettings;
  readonly #denyRead: readonly string[];
  readonly #id = randomUUID();
  readonly files: SandboxFiles;
  readonly #commands: ContainerCommands;
  /** Host paths hidden when the container was created, with their identity then. */
  #masked = new Map<string, string>();
  #started?: Promise<string>;
  #closing?: Promise<void>;
  #closed = false;

  constructor(settings: ContainerSettings, { root, denyRead }: { root?: string; denyRead?: readonly string[] }) {
    if (typeof root !== "string" || !root.trim()) invalidConfiguration("sandbox.root must be the path of a directory");
    this.#settings = settings;
    this.#denyRead = [...DEFAULT_DENY_READ, ...stringList(denyRead, "denyRead")];
    try {
      this.hostRoot = realpathSync(root);
    } catch (error) {
      invalidConfiguration(`DockerSandbox root ${root} must be an existing directory`, error);
    }
    // Windows paths mean nothing in a Linux container.
    this.root = process.platform === "win32" ? WINDOWS_ROOT : this.hostRoot;
    this.#commands = new ContainerCommands({
      engine: this.#settings.engine, root: this.root,
      // shortcut: only the command container is started again; with allowedDomains the proxy stays stopped until the sandbox is restarted.
      restart: (container) => startTethered(this.#settings.engine, container).catch((cause: unknown) => {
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
    const handle = await this.#open((container) => this.#commands.spawn(container, file, cwd, { ...options, env: { ...this.#settings.env, ...options.env } }));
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
    const engine = this.#settings.engine;
    const ping = await engine.send("GET", "/_ping", undefined, PING_TIMEOUT_MS).catch((error: unknown) => {
      throw asUnavailable(error);
    });
    if (ping.text !== PING_REPLY) throw sandboxUnavailable(`Docker Engine at ${engine.address} is not ready: ${ping.status} ${ping.text}`);
    const labels = { [LABEL]: this.#id };
    try {
      const image = await prepareImage(engine, this.#settings.setup);
      let network = NO_NETWORK;
      let proxy: string[] = [];
      if (this.#settings.domains.allowed.length) {
        network = `${NETWORK_PREFIX}${this.#id}`;
        await createNetwork(engine, network, labels);
        const id = await startProxyContainer(engine, this.#settings.domains, labels, { network });
        const { NetworkSettings } = await engine.call<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>("GET", `/containers/${id}/json`);
        proxy = proxyEnvironment(NetworkSettings.Networks[network]!.IPAddress);
      }
      const hidden = this.#hidden();
      const git = gitMetadata(this.hostRoot);
      this.#masked = new Map(hidden.map(({ path }) => [path, identity(path)]));
      const { Id } = await engine.call<{ Id: string }>("POST", "/containers/create", {
        Image: image, Entrypoint: KEEP_ALIVE, Cmd: [], WorkingDir: this.root, Labels: labels, ...TETHERED,
        // Files the commands create stay owned by the developer.
        ...(process.platform === "linux" ? { User: `${process.getuid!()}:${process.getgid!()}`, Env: [...proxy, ...USER_HOME] } : { Env: proxy }),
        HostConfig: {
          Init: true, NetworkMode: network, SecurityOpt: [NO_NEW_PRIVILEGES], ...this.#settings.limits,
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
    const containers = await this.#settings.engine.call<{ Id: string }[]>("GET", `/containers/json?all=true&filters=${filters}`);
    await Promise.all(containers.map(({ Id }) => this.#settings.engine.remove(`/containers/${Id}?force=true`)));
    const networks = await this.#settings.engine.call<{ Id: string }[]>("GET", `/networks?filters=${filters}`);
    await Promise.all(networks.map(({ Id }) => this.#settings.engine.remove(`/networks/${Id}`)));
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
