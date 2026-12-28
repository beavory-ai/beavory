import { createHash } from "node:crypto";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { asUnavailable, BeavorySandboxError, engineFailed, invalidConfiguration, SANDBOX_ENGINE_FAILED, sandboxClosed, sandboxUnavailable } from "../errors.js";
import { checkProgram, commandDirectory, positiveInteger } from "../options.js";
import type { Sandbox, SandboxFiles, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import { ContainerCommands, PID_DIRECTORY, PID_PREFIX } from "./commands.js";
import { containerFiles } from "./files.js";
import { HOME, prepareImage, USER } from "./image.js";
import { CONFLICT, createNetwork, hasStatus, NO_NETWORK, NO_NEW_PRIVILEGES, NOT_FOUND, proxyEnvironment, proxyKey, startProxyContainer } from "./network.js";
import type { ContainerSettings } from "./sandbox.js";

interface Container {
  Id: string;
  State: { Running: boolean };
  HostConfig: { NetworkMode: string };
  NetworkSettings: { Networks: Record<string, { NetworkID: string }> };
}
interface Listed { Id: string; Names: string[]; State: string; Labels: Record<string, string>; Created: number; NetworkSettings: { Networks: Record<string, unknown> } }
interface Network { Id: string; Name: string; Containers: Record<string, unknown> }

const DEFAULT_MAX_RUNNING = 20;
const DEFAULT_WAIT_MS = 60_000;
const DEFAULT_IDLE_MS = 5 * 60_000;
// A sign of life can take seconds on a loaded host; with less, a machine in use could stop.
const MIN_IDLE_MS = 10_000;
const MAX_NAME_LENGTH = 256;
// Every container and network of a machine starts with this, then a hash, because Docker allows few characters in names.
const MACHINE_PREFIX = "beavory-machine-";
const PROXY_PREFIX = "beavory-proxy-";
const MACHINE_LABEL = "beavory.machine";
// How often its users show a machine is in use, in milliseconds; absent on one that never stops by itself.
const BEAT_LABEL = "beavory.machine.beat";
const PROXY_LABEL = "beavory.proxy";
const PROXY_HOST = "beavory-proxy";
const RUNNING = "running";
// Commands run as another user, so only this one can reach the machine's own bookkeeping.
const ROOT_USER = "0:0";
const STATE = "/run/beavory";
/** Commands show the machine is in use this often, or more often with a short idleMs. */
const BEAT_MS = 10_000;
const BEATS_PER_IDLE = 4;
// A machine whose last sign of life is older than this many beats has nothing running and may make room for another.
const EVICTABLE_BEATS = 3;
const POLL_MS = 50;
const CAPACITY_POLL_MS = 500;
const START_TIMEOUT_MS = 60_000;
const SWEEP_MS = 30_000;
const PROXY_GRACE_MS = 60_000;
// Whole seconds, so only an age above a limit is certain to have reached it.
const AGE = `$(($(date +%s) - $(stat -c %Y ${STATE}/beat)))`;
// Announces the stop, then looks again: use() either is seen here or sees the announcement, so nothing starts in a machine that is stopping.
const STOP_IF_IDLE = `touch ${STATE}/stopping; if [ ${AGE} -gt "$1" ]; then`;
// $1 is the idle time in seconds, $2 how often to look.
const WATCH = `mkdir -p ${STATE}; chmod 700 ${STATE}; rm -f ${STATE}/stopping ${PID_DIRECTORY}/${PID_PREFIX}*.pid; touch ${STATE}/beat
while sleep "$2"; do
  [ ${AGE} -gt "$1" ] || continue
  ${STOP_IF_IDLE} exit 0; fi
  rm -f ${STATE}/stopping
done`;
const KEEP = `mkdir -p ${STATE}; rm -f ${STATE}/stopping ${PID_DIRECTORY}/${PID_PREFIX}*.pid; exec sleep infinity`;
const USE = `mkdir -p ${STATE} ${HOME} && chown ${USER} ${HOME} && touch ${STATE}/beat && [ ! -e ${STATE}/stopping ]`;
const PRINT_AGE = `echo ${AGE}`;
const EVICT = `${STOP_IF_IDLE} kill -TERM 1; else rm -f ${STATE}/stopping; exit 1; fi`;

function checkName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME_LENGTH || name.includes("\0"))
    invalidConfiguration(`sandbox.name must be a non-empty string of at most ${MAX_NAME_LENGTH} characters without NUL`);
}

function containerName(name: string): string {
  return MACHINE_PREFIX + createHash("sha256").update(name).digest("hex").slice(0, 32);
}

function removed(cause?: unknown): BeavorySandboxError {
  return sandboxUnavailable("The machine was removed; create a new DockerSandbox to start over", cause);
}

/** What the sandboxes of this process on one engine share, by the engine's address. */
interface Shared {
  /** Machines this process has admitted but Docker may not count as running yet. */
  admitted: number;
  admission: Promise<unknown>;
  swept: number;
}
const engines = new Map<string, Shared>();

/**
 * One process's hold on a named machine, shared by every process that can reach its Docker. Docker is the only record of
 * the machines, so processes need no coordination: a name belongs to one container, and an unused machine stops by itself.
 */
export class NamedSandbox implements Sandbox {
  readonly isolation = "container" as const;
  readonly location = "remote" as const;
  readonly root = HOME;
  readonly files: SandboxFiles;
  readonly #settings: ContainerSettings;
  readonly #name: string;
  readonly #container: string;
  readonly #maxRunning: number;
  readonly #waitMs: number;
  readonly #idleMs: number | false;
  readonly #beatMs: number;
  readonly #shared: Shared;
  readonly #commands: ContainerCommands;
  /** Commands and file operations under way: while there are any, the machine is shown to be in use. */
  #active = 0;
  #beating?: NodeJS.Timeout;
  #lastUse = 0;
  #started?: Promise<void>;
  #closed = false;

  constructor(settings: ContainerSettings, { name, maxRunning, waitMs, idleMs = DEFAULT_IDLE_MS }: { name: string; maxRunning?: number; waitMs?: number; idleMs?: number | false }) {
    checkName(name);
    this.#settings = settings;
    this.#name = name;
    this.#container = containerName(name);
    this.#maxRunning = positiveInteger(maxRunning, DEFAULT_MAX_RUNNING, "maxRunning");
    this.#waitMs = positiveInteger(waitMs, DEFAULT_WAIT_MS, "waitMs");
    if (idleMs !== false && !(Number.isSafeInteger(idleMs) && idleMs >= MIN_IDLE_MS))
      invalidConfiguration(`sandbox.idleMs must be false or a whole number of at least ${MIN_IDLE_MS}`);
    this.#idleMs = idleMs;
    this.#beatMs = idleMs === false ? BEAT_MS : Math.min(BEAT_MS, idleMs / BEATS_PER_IDLE);
    const { address } = settings.engine;
    this.#shared = engines.get(address) ?? { admitted: 0, admission: Promise.resolve(), swept: 0 };
    engines.set(address, this.#shared);
    this.#commands = new ContainerCommands({
      engine: settings.engine, root: HOME, user: USER, env: { HOME },
      restart: () => this.#open(false),
    });
    this.files = containerFiles((command, input) => this.#using(() => this.#commands.run(this.#container, command, input)));
  }

  start(): Promise<void> {
    if (this.#closed) return Promise.reject(sandboxClosed());
    return this.#started ??= this.#open(true).catch((error: unknown) => {
      this.#started = undefined;
      throw error;
    });
  }

  async spawn(file: string, options: SandboxSpawnOptions = {}): Promise<SandboxProcess> {
    if (this.#closed) throw sandboxClosed();
    checkProgram(file);
    const cwd = commandDirectory(HOME, options.cwd, posix);
    const child = await this.#using(async () => {
      const child = await this.#commands.spawn(this.#container, file, cwd, { ...options, env: { ...this.#settings.env, ...options.env } });
      // Held until it ends, beyond this call.
      this.#hold();
      void child.exited.then(() => this.#release());
      return child;
    });
    if (this.#closed) {
      await child.kill();
      throw sandboxClosed();
    }
    return child;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#commands.running].map((child) => child.kill()));
  }

  async stop(): Promise<void> {
    // Also 304, when it is stopped already.
    await this.#settings.engine.call("POST", `/containers/${this.#container}/stop?t=1`).catch((error: unknown) => {
      if (!hasStatus(error, NOT_FOUND)) throw error;
    });
  }

  async remove(): Promise<void> {
    this.#closed = this.#commands.closed = true;
    // A start under way would create it again.
    await this.#started?.catch(() => undefined);
    for (const deadline = Date.now() + START_TIMEOUT_MS; ;) {
      try {
        await this.#settings.engine.remove(`/containers/${this.#container}?force=true&v=true`);
        break;
      } catch (error) {
        // Another process is removing it: done once it is gone.
        if (!hasStatus(error, CONFLICT) || Date.now() > deadline) throw error;
        await sleep(POLL_MS);
      }
    }
    await this.#removeNetwork(this.#container);
    await Promise.all([...this.#commands.running].map((child) => child.exited));
  }

  /** Brings the machine up and marks it used; creates it only with `create`. */
  async #open(create: boolean): Promise<void> {
    await this.#bringUp(create).catch((error: unknown) => {
      throw error instanceof BeavorySandboxError && error.code !== SANDBOX_ENGINE_FAILED ? error : asUnavailable(error);
    });
    this.#lastUse = Date.now();
  }

  /** Runs `work` while the machine is shown to be in use. */
  async #using<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closed) throw sandboxClosed();
    await this.start();
    this.#hold();
    try {
      // A recent sign of life covers this call; the timer continues from there.
      if (Date.now() - this.#lastUse >= this.#beatMs) await this.#open(false);
      if (this.#closed) throw sandboxClosed();
      return await work();
    } catch (error) {
      throw hasStatus(error, NOT_FOUND) ? removed(error) : error;
    } finally {
      this.#release();
    }
  }

  #hold(): void {
    this.#active++;
    this.#beating ??= setInterval(() => {
      // A sign that fails now is repeated by the next one; a machine that stopped ends its commands.
      this.#use(this.#container).then((used) => {
        if (used) this.#lastUse = Date.now();
      }, () => undefined);
    }, this.#beatMs).unref();
  }

  #release(): void {
    if (--this.#active) return;
    clearInterval(this.#beating);
    this.#beating = undefined;
  }

  async #bringUp(create: boolean): Promise<void> {
    const container = this.#container;
    let deadline = Date.now() + START_TIMEOUT_MS;
    let last: unknown;
    while (Date.now() < deadline) {
      const reply = await this.#settings.engine.send("GET", `/containers/${container}/json`);
      if (reply.status === NOT_FOUND) {
        if (!create) throw removed();
        await this.#create();
        deadline = Date.now() + START_TIMEOUT_MS;
        continue;
      }
      if (reply.status !== 200) throw engineFailed(`Docker could not describe the machine: ${reply.status} ${reply.text}`);
      const state = JSON.parse(reply.text) as Container;
      try {
        if (state.State.Running) {
          await this.#connect(container, state);
          if (await this.#use(container)) return;
        } else {
          await this.#wake(container, state);
          deadline = Date.now() + START_TIMEOUT_MS;
          continue;
        }
      } catch (error) {
        // Another process stopped, started or connected it at the same moment: look again.
        if (!(error instanceof BeavorySandboxError) || error.details?.status === undefined) throw error;
        last = error;
      }
      await sleep(POLL_MS);
    }
    throw sandboxUnavailable(`The machine did not start within ${START_TIMEOUT_MS} ms: ${last instanceof Error ? last.message : "it keeps stopping"}`, last);
  }

  async #create(): Promise<void> {
    const container = this.#container;
    const online = this.#settings.domains.allowed.length > 0;
    const image = await prepareImage(this.#settings.engine, this.#settings.setup);
    if (online) await this.#network(container);
    const [Entrypoint, RestartPolicy] = this.#idleMs === false
      // Works on without its creator, also after Docker restarts.
      ? [["sh", "-c", KEEP], { Name: "unless-stopped" }]
      : [["sh", "-c", WATCH, "sh", String(Math.ceil(this.#idleMs / 1000)), String(Math.max(1, Math.floor(this.#beatMs / 1000)))], undefined];
    await this.#settings.engine.call("POST", `/containers/create?name=${container}`, {
      Image: image, Entrypoint, Cmd: [], User: ROOT_USER, WorkingDir: "/", Labels: { [MACHINE_LABEL]: this.#name, ...(this.#idleMs === false ? {} : { [BEAT_LABEL]: String(this.#beatMs) }) },
      Env: online ? proxyEnvironment(PROXY_HOST) : [],
      HostConfig: { Init: true, NetworkMode: online ? container : NO_NETWORK, SecurityOpt: [NO_NEW_PRIVILEGES], RestartPolicy, ...this.#settings.limits },
    }).catch((error: unknown) => {
      // Another process created it first: join that one.
      if (!hasStatus(error, CONFLICT)) throw error;
    });
  }

  /** Starts a stopped machine once there is a place for it. */
  async #wake(container: string, state: Container): Promise<void> {
    await this.#admit(container);
    try {
      await this.#connect(container, state);
      await this.#settings.engine.call("POST", `/containers/${container}/start`);
    } finally {
      this.#shared.admitted--;
    }
    this.#sweep();
  }

  /** Waits for a place among maxRunning. */
  async #admit(container: string): Promise<void> {
    for (const deadline = Date.now() + this.#waitMs; ;) {
      // One look at a time in this process, or two could take the same place; the wait between looks holds up no one.
      const look = this.#shared.admission.then(() => this.#takePlace(container));
      this.#shared.admission = look.catch(() => undefined);
      if (await look) return;
      const left = deadline - Date.now();
      if (left <= 0) throw new BeavorySandboxError("SandboxCapacity", `${this.#maxRunning} sandboxes are running and none became free within ${this.#waitMs} ms`);
      await sleep(Math.min(CAPACITY_POLL_MS, left));
    }
  }

  /**
   * Takes a place, stopping the machine unused longest when there is none; false when all are in use.
   * shortcut: processes count before they start, so several starting at the same moment can pass the limit by one each.
   */
  async #takePlace(container: string): Promise<boolean> {
    for (; ;) {
      const running = (await this.#listed({ label: [MACHINE_LABEL], status: [RUNNING] })).filter(({ Names }) => Names[0] !== `/${container}`);
      if (running.length + this.#shared.admitted < this.#maxRunning) break;
      if (!await this.#evict(running)) return false;
    }
    this.#shared.admitted++;
    return true;
  }

  /** Stops the machine unused longest; false when all are in use. */
  async #evict(running: readonly Listed[]): Promise<boolean> {
    const ages = await Promise.all(running.filter(({ Labels }) => BEAT_LABEL in Labels).map(async ({ Id, Labels }) => {
      const { stdout, exitCode } = await this.#asRoot(Id, PRINT_AGE).catch(() => ({ stdout: "", exitCode: null }));
      // By the machine's own beat: its creator may have other options than this one.
      return { Id, age: exitCode === 0 ? Number(stdout.toString()) : -1, limit: Math.ceil(Number(Labels[BEAT_LABEL]) * EVICTABLE_BEATS / 1000) };
    }));
    const oldest = ages.filter(({ age, limit }) => age > limit).sort((left, right) => right.age - left.age)[0];
    if (!oldest) return false;
    await this.#asRoot(oldest.Id, EVICT, String(oldest.limit)).catch(() => undefined);
    // Its place is free once Docker reports it stopped.
    await this.#settings.engine.send("POST", `/containers/${oldest.Id}/wait?condition=not-running`).catch(() => undefined);
    return true;
  }

  /** Connects the machine and the proxy for the current rules to the machine's network, and any other proxy off it. */
  async #connect(container: string, { Id, HostConfig, NetworkSettings }: Container): Promise<void> {
    const attached = NetworkSettings.Networks[container];
    if (!this.#settings.domains.allowed.length) {
      if (attached) await this.#disconnect(container, Id);
      return;
    }
    if (HostConfig.NetworkMode === NO_NETWORK)
      invalidConfiguration("This machine was created without network and cannot get one; remove it to create it again with allowedDomains");
    const network = await this.#network(container);
    if (attached?.NetworkID !== network.Id) {
      // Left from a network that was removed while the machine was stopped.
      if (attached) await this.#disconnect(container, Id);
      await this.#settings.engine.call("POST", `/networks/${network.Id}/connect`, { Container: Id });
    }
    const proxy = await startProxyContainer(this.#settings.engine, this.#settings.domains, { [PROXY_LABEL]: "" }, { name: PROXY_PREFIX + proxyKey(this.#settings.domains) });
    const { Id: proxyId } = await this.#settings.engine.call<{ Id: string }>("GET", `/containers/${proxy}/json`);
    for (const other of Object.keys(network.Containers)) if (other !== Id && other !== proxyId) await this.#disconnect(container, other);
    if (!(proxyId in network.Containers))
      await this.#settings.engine.call("POST", `/networks/${network.Id}/connect`, { Container: proxyId, EndpointConfig: { Aliases: [PROXY_HOST] } });
  }

  async #network(name: string): Promise<Network> {
    const find = () => this.#settings.engine.call<Network>("GET", `/networks/${name}`);
    return find().catch(async (error: unknown) => {
      if (!hasStatus(error, NOT_FOUND)) throw error;
      await createNetwork(this.#settings.engine, name, { [MACHINE_LABEL]: "" }).catch((cause: unknown) => {
        if (!hasStatus(cause, CONFLICT)) throw cause;
      });
      return find();
    });
  }

  async #disconnect(network: string, container: string): Promise<void> {
    await this.#settings.engine.send("POST", `/networks/${network}/disconnect`, { Container: container, Force: true });
  }

  async #removeNetwork(name: string): Promise<void> {
    const reply = await this.#settings.engine.send("GET", `/networks/${name}`);
    if (reply.status === NOT_FOUND) return;
    // The stopped machine too, or it could not start on a new network.
    for (const container of [name, ...Object.keys((JSON.parse(reply.text) as Network).Containers)]) await this.#disconnect(name, container);
    await this.#settings.engine.remove(`/networks/${name}`);
  }

  /** Removes the networks of stopped machines, so a proxy holds connections for running ones only, and proxies left without any. */
  #sweep(): void {
    if (Date.now() - this.#shared.swept < SWEEP_MS) return;
    this.#shared.swept = Date.now();
    void (async () => {
      const filters = encodeURIComponent(JSON.stringify({ label: [MACHINE_LABEL] }));
      const networks = await this.#settings.engine.call<Network[]>("GET", `/networks?filters=${filters}`);
      for (const { Name } of networks) {
        const reply = await this.#settings.engine.send("GET", `/containers/${Name}/json`);
        // A machine that is starting right now loses its network here and gets a new one when #bringUp looks again.
        if (reply.status === NOT_FOUND || !(JSON.parse(reply.text) as Container).State.Running) await this.#removeNetwork(Name);
      }
      for (const { Id, Created, NetworkSettings } of await this.#listed({ label: [PROXY_LABEL] }))
        // One network is Docker's bridge; a proxy just created may not have its machine's yet.
        if (Object.keys(NetworkSettings.Networks).length === 1 && Date.now() - Created * 1000 > PROXY_GRACE_MS)
          await this.#settings.engine.remove(`/containers/${Id}?force=true`);
    })().catch(() => undefined);
  }

  #listed(filters: Record<string, string[]>): Promise<Listed[]> {
    return this.#settings.engine.call<Listed[]>("GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify(filters))}`);
  }

  /** Shows the machine is in use; false when it is stopping. */
  async #use(container: string): Promise<boolean> {
    return (await this.#asRoot(container, USE)).exitCode === 0;
  }

  #asRoot(container: string, script: string, ...args: string[]) {
    return new ContainerCommands({
      engine: this.#settings.engine, root: "/", user: ROOT_USER,
      restart: () => Promise.reject(engineFailed("The machine stopped", undefined, { status: CONFLICT })),
    }).run(container, ["sh", "-c", script, "sh", ...args]);
  }
}
