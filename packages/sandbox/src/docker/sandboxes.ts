import { createHash } from "node:crypto";
import { posix } from "node:path";
import { createSecureContext } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import { asUnavailable, BeavorySandboxError, engineFailed, invalidConfiguration, SANDBOX_ENGINE_FAILED, sandboxClosed, sandboxUnavailable } from "../errors.js";
import { checkProgram, commandDirectory, domainRules } from "../options.js";
import type { Sandbox, SandboxFiles, SandboxInfo, SandboxProcess, SandboxProvider, SandboxSpawnOptions } from "../types.js";
import { ContainerCommands, PID_DIRECTORY, PID_PREFIX } from "./commands.js";
import { Engine, type RemoteEngine } from "./engine.js";
import { containerFiles } from "./files.js";
import { HOME, prepareImage, USER } from "./image.js";
import { CONFLICT, createNetwork, hasStatus, NO_NETWORK, NO_NEW_PRIVILEGES, NOT_FOUND, proxyEnvironment, proxyKey, startProxyContainer } from "./network.js";
import { DEFAULT_MEMORY_BYTES, DEFAULT_PIDS_LIMIT, DEFAULT_SOCKET, nonEmptyString, positiveInteger } from "./sandbox.js";

export interface DockerSandboxesOptions {
  /** The image of new machines; it needs `sh`. By default one with Python, Node.js, git and a compiler, which is built the first time (about a minute). */
  image?: string;
  /** Shell commands run once as root to add to the image, such as `apt-get update && apt-get install -y ffmpeg`. Each Docker runs them when they are new to it; the image keeps their text, so keep secrets out. */
  setup?: string;
  /** Hosts commands may reach through a proxy container; `*.example.com` matches subdomains, `*` every host on the public internet, which is the default. An empty list means no network. */
  allowedDomains?: readonly string[];
  /** Hosts commands may not reach although `allowedDomains` matches them; `*.example.com` matches subdomains. */
  deniedDomains?: readonly string[];
  /** Memory limit of each machine in bytes. Default 1 GiB. */
  memoryBytes?: number;
  /** Most processes each machine may run at once. Default 512. */
  pidsLimit?: number;
  /** Processors each machine may use, such as 0.5. No limit by default. */
  cpus?: number;
  /** Most machines running at once on this Docker, over every process that uses it. Default 20. */
  maxRunning?: number;
  /** How long get() waits for a place among `maxRunning` before it rejects SandboxCapacity. Default 60 seconds. */
  waitMs?: number;
  /** A machine nobody used for this long stops, keeping its files and installed software. Default 5 minutes, at least 10 seconds; false keeps it running. */
  idleMs?: number | false;
  /** Unix socket path or Windows named pipe; default /var/run/docker.sock, or //./pipe/docker_engine on Windows. */
  socketPath?: string;
  /** Another machine whose Docker runs the sandboxes, instead of `socketPath`. Needs `ca`, `cert` and `key`. */
  host?: string;
  /** Port of Docker on `host`. Default 2376. */
  port?: number;
  /** Certificate of the authority that signed the certificate of `host`, in PEM format. */
  ca?: string | Buffer;
  /** This client's certificate for `host`, in PEM format. */
  cert?: string | Buffer;
  /** Private key of `cert`, in PEM format. */
  key?: string | Buffer;
  /** Environment variables of every command; those given to spawn() override them. Commands can read them all, so keep secrets out. */
  env?: Readonly<Record<string, string>>;
}

interface Container {
  Id: string;
  State: { Running: boolean };
  HostConfig: { NetworkMode: string };
  NetworkSettings: { Networks: Record<string, { NetworkID: string }> };
}
interface Listed { Id: string; Names: string[]; State: string; Labels: Record<string, string>; Created: number; NetworkSettings: { Networks: Record<string, unknown> } }
interface Network { Id: string; Name: string; Containers: Record<string, unknown> }

// Agents install packages and fetch what a task needs; the proxy keeps private networks out.
const ANY_DOMAIN = ["*"];
const DEFAULT_MAX_RUNNING = 20;
const DEFAULT_WAIT_MS = 60_000;
const DEFAULT_IDLE_MS = 5 * 60_000;
// A sign of life can take seconds on a loaded host; with less, a machine in use could stop.
const MIN_IDLE_MS = 10_000;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_NAME_LENGTH = 256;
const DEFAULT_PORT = 2376;
const MAX_PORT = 65_535;
const NANO_CPUS = 1e9;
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
const NEVER = "0001-";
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
  if (typeof name !== "string" || !name || name.length > MAX_NAME_LENGTH || name.includes("\0"))
    invalidConfiguration(`A sandbox name must be a string of 1 to ${MAX_NAME_LENGTH} characters without NUL`);
}

/** Where Docker is. Whoever controls it controls its machine, so another machine is reached with certificates only. */
function engineTarget({ socketPath, host, port, ca, cert, key }: DockerSandboxesOptions): string | RemoteEngine {
  if (host === undefined) {
    if ([port, ca, cert, key].some((value) => value !== undefined)) invalidConfiguration("sandbox.port, ca, cert and key need a host");
    return nonEmptyString(socketPath, DEFAULT_SOCKET, "socketPath");
  }
  if (socketPath !== undefined) invalidConfiguration("Give sandbox.host or sandbox.socketPath, not both");
  if (!ca || !cert || !key) invalidConfiguration("sandbox.host needs ca, cert and key: Docker without certificates gives its machine to anyone who reaches the port");
  if (positiveInteger(port, DEFAULT_PORT, "port") > MAX_PORT) invalidConfiguration(`sandbox.port must be at most ${MAX_PORT}`);
  try {
    createSecureContext({ ca, cert, key });
  } catch (error) {
    invalidConfiguration(`sandbox.ca, cert and key must be a matching certificate and key in PEM format: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { host: nonEmptyString(host, host, "host"), port: port ?? DEFAULT_PORT, ca, cert, key };
}

function containerName(name: string): string {
  return MACHINE_PREFIX + createHash("sha256").update(name).digest("hex").slice(0, 32);
}

/**
 * Named machines on one Docker Engine, shared by every process that can reach it. Docker is the only record of them, so
 * processes need no coordination: a name belongs to one container, and an unused machine stops by itself.
 */
export class DockerSandboxes implements SandboxProvider {
  readonly #engine: Engine;
  /** Undefined for the one this package builds. */
  readonly #image?: string;
  readonly #setup?: string;
  #ready?: Promise<string>;
  readonly #domains: ReturnType<typeof domainRules>;
  readonly #limits: Record<string, unknown>;
  readonly #maxRunning: number;
  readonly #waitMs: number;
  readonly #idleMs: number | false;
  readonly #beatMs: number;
  readonly #env: Readonly<Record<string, string>>;
  readonly #opening = new Map<string, Promise<void>>();
  /** Machines this process has admitted but Docker may not count as running yet. */
  #admitted = 0;
  #admission: Promise<unknown> = Promise.resolve();
  #swept = 0;

  constructor(options: DockerSandboxesOptions = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options))
      invalidConfiguration("DockerSandboxes options must be an object");
    const { image, setup, allowedDomains = ANY_DOMAIN, deniedDomains, memoryBytes, pidsLimit, cpus, maxRunning, waitMs, idleMs = DEFAULT_IDLE_MS, env = {} } = options;
    if (image !== undefined) this.#image = nonEmptyString(image, image, "image");
    if (setup !== undefined) this.#setup = nonEmptyString(setup, setup, "setup");
    this.#domains = domainRules(allowedDomains, deniedDomains);
    if (cpus !== undefined && !(Number.isFinite(cpus) && cpus > 0)) invalidConfiguration("sandbox.cpus must be a positive number");
    this.#limits = {
      Memory: positiveInteger(memoryBytes, DEFAULT_MEMORY_BYTES, "memoryBytes"),
      PidsLimit: positiveInteger(pidsLimit, DEFAULT_PIDS_LIMIT, "pidsLimit"),
      ...(cpus === undefined ? {} : { NanoCpus: Math.ceil(cpus * NANO_CPUS) }),
    };
    this.#maxRunning = positiveInteger(maxRunning, DEFAULT_MAX_RUNNING, "maxRunning");
    this.#waitMs = positiveInteger(waitMs, DEFAULT_WAIT_MS, "waitMs");
    if (idleMs !== false && !(Number.isSafeInteger(idleMs) && idleMs >= MIN_IDLE_MS))
      invalidConfiguration(`sandbox.idleMs must be false or a whole number of at least ${MIN_IDLE_MS}`);
    this.#idleMs = idleMs;
    this.#beatMs = idleMs === false ? BEAT_MS : Math.min(BEAT_MS, idleMs / BEATS_PER_IDLE);
    if (env === null || typeof env !== "object" || Object.entries(env).some(([name, value]) => !name || /[=\0]/.test(name) || typeof value !== "string" || value.includes("\0")))
      invalidConfiguration("sandbox.env must map variable names to strings");
    this.#env = { ...env };
    this.#engine = new Engine(engineTarget(options));
  }

  async get(name: string): Promise<Sandbox> {
    checkName(name);
    const machine = new Machine({
      engine: this.#engine, container: containerName(name), beatMs: this.#beatMs, env: this.#env,
      open: (create) => this.#open(name, create), use: () => this.#use(containerName(name)),
    });
    await machine.start();
    return machine;
  }

  async stop(name: string): Promise<void> {
    checkName(name);
    // Also 304, when it is stopped already.
    await this.#engine.call("POST", `/containers/${containerName(name)}/stop?t=1`).catch((error: unknown) => {
      if (!hasStatus(error, NOT_FOUND)) throw error;
    });
  }

  async remove(name: string): Promise<void> {
    checkName(name);
    const container = containerName(name);
    for (const deadline = Date.now() + START_TIMEOUT_MS; ;) {
      try {
        await this.#engine.remove(`/containers/${container}?force=true&v=true`);
        break;
      } catch (error) {
        // Another process is removing it: done once it is gone.
        if (!hasStatus(error, CONFLICT) || Date.now() > deadline) throw error;
        await sleep(POLL_MS);
      }
    }
    await this.#removeNetwork(container);
  }

  async list({ limit = DEFAULT_LIST_LIMIT, cursor }: { limit?: number; cursor?: string } = {}): Promise<{ items: SandboxInfo[]; nextCursor?: string }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) invalidConfiguration(`limit must be an integer from 1 to ${MAX_LIST_LIMIT}`);
    const machines = (await this.#listed({ label: [MACHINE_LABEL] })).map((machine) => ({ ...machine, key: machine.Names[0] ?? "" }))
      .filter(({ key }) => cursor === undefined || key > cursor).sort((left, right) => left.key < right.key ? -1 : 1);
    const page = machines.slice(0, limit);
    const items = await Promise.all(page.map(async ({ Id, Labels }): Promise<SandboxInfo[]> => {
      const reply = await this.#engine.send("GET", `/containers/${Id}/json`);
      // Removed since it was listed.
      if (reply.status === NOT_FOUND) return [];
      const { Created, State } = JSON.parse(reply.text) as { Created: string; State: { Running: boolean; FinishedAt: string } };
      const used = State.Running ? new Date() : new Date(State.FinishedAt.startsWith(NEVER) ? Created : State.FinishedAt);
      return [{ name: Labels[MACHINE_LABEL]!, status: State.Running ? RUNNING : "stopped", lastUsedAt: used.toISOString() }];
    }));
    return { items: items.flat(), ...(machines.length > limit ? { nextCursor: page.at(-1)!.key } : {}) };
  }

  /** Brings the machine up and marks it used; calls for one name share the work. */
  #open(name: string, create: boolean): Promise<void> {
    let opening = this.#opening.get(name);
    if (!opening) {
      opening = this.#bringUp(name, create).catch((error: unknown) => {
        throw error instanceof BeavorySandboxError && error.code !== SANDBOX_ENGINE_FAILED ? error : asUnavailable(error);
      }).finally(() => this.#opening.delete(name));
      this.#opening.set(name, opening);
    }
    return opening;
  }

  async #bringUp(name: string, create: boolean): Promise<void> {
    const container = containerName(name);
    let deadline = Date.now() + START_TIMEOUT_MS;
    let last: unknown;
    while (Date.now() < deadline) {
      const reply = await this.#engine.send("GET", `/containers/${container}/json`);
      if (reply.status === NOT_FOUND) {
        if (!create) throw removed();
        await this.#create(name, container);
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
          await this.#start(container, state);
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

  async #create(name: string, container: string): Promise<void> {
    const online = this.#domains.allowed.length > 0;
    const image = await this.#prepareImage();
    if (online) await this.#network(container);
    const [Entrypoint, RestartPolicy] = this.#idleMs === false
      // Works on without its creator, also after Docker restarts.
      ? [["sh", "-c", KEEP], { Name: "unless-stopped" }]
      : [["sh", "-c", WATCH, "sh", String(Math.ceil(this.#idleMs / 1000)), String(Math.max(1, Math.floor(this.#beatMs / 1000)))], undefined];
    await this.#engine.call("POST", `/containers/create?name=${container}`, {
      Image: image, Entrypoint, Cmd: [], User: ROOT_USER, WorkingDir: "/", Labels: { [MACHINE_LABEL]: name, ...(this.#idleMs === false ? {} : { [BEAT_LABEL]: String(this.#beatMs) }) },
      Env: online ? proxyEnvironment(PROXY_HOST) : [],
      HostConfig: { Init: true, NetworkMode: online ? container : NO_NETWORK, SecurityOpt: [NO_NEW_PRIVILEGES], RestartPolicy, ...this.#limits },
    }).catch((error: unknown) => {
      // Another process created it first: join that one.
      if (!hasStatus(error, CONFLICT)) throw error;
    });
  }

  async #prepareImage(): Promise<string> {
    // One build for all names asked for at once; checked again later, since someone may delete the image.
    return this.#ready ??= prepareImage(this.#engine, this.#image, this.#setup).finally(() => this.#ready = undefined);
  }

  /** Starts a stopped machine once there is a place for it. */
  async #start(container: string, state: Container): Promise<void> {
    const admission = this.#admission.then(() => this.#admit(container));
    this.#admission = admission.catch(() => undefined);
    await admission;
    try {
      await this.#connect(container, state);
      await this.#engine.call("POST", `/containers/${container}/start`);
    } finally {
      this.#admitted--;
    }
    this.#sweep();
  }

  /**
   * Waits for a place among maxRunning, stopping the machine unused longest when there is none.
   * shortcut: processes count before they start, so several starting at the same moment can pass the limit by one each.
   */
  async #admit(container: string): Promise<void> {
    for (const deadline = Date.now() + this.#waitMs; ;) {
      const running = (await this.#listed({ label: [MACHINE_LABEL], status: [RUNNING] })).filter(({ Names }) => Names[0] !== `/${container}`);
      if (running.length + this.#admitted < this.#maxRunning) break;
      if (Date.now() >= deadline)
        throw new BeavorySandboxError("SandboxCapacity", `${this.#maxRunning} machines are running and none became free within ${this.#waitMs} ms`);
      if (!await this.#evict(running)) await sleep(Math.min(CAPACITY_POLL_MS, Math.max(1, deadline - Date.now())));
    }
    this.#admitted++;
  }

  /** Stops the machine unused longest; false when all are in use. */
  async #evict(running: readonly Listed[]): Promise<boolean> {
    const ages = await Promise.all(running.filter(({ Labels }) => BEAT_LABEL in Labels).map(async ({ Id, Labels }) => {
      const { stdout, exitCode } = await this.#asRoot(Id, PRINT_AGE).catch(() => ({ stdout: "", exitCode: null }));
      // By the machine's own beat: its creator may have other options than this provider.
      return { Id, age: exitCode === 0 ? Number(stdout.toString()) : -1, limit: Math.ceil(Number(Labels[BEAT_LABEL]) * EVICTABLE_BEATS / 1000) };
    }));
    const oldest = ages.filter(({ age, limit }) => age > limit).sort((left, right) => right.age - left.age)[0];
    if (!oldest) return false;
    await this.#asRoot(oldest.Id, EVICT, String(oldest.limit)).catch(() => undefined);
    // Its place is free once Docker reports it stopped.
    await this.#engine.send("POST", `/containers/${oldest.Id}/wait?condition=not-running`).catch(() => undefined);
    return true;
  }

  /** Connects the machine and the proxy for the current rules to the machine's network, and any other proxy off it. */
  async #connect(container: string, { Id, HostConfig, NetworkSettings }: Container): Promise<void> {
    const attached = NetworkSettings.Networks[container];
    if (!this.#domains.allowed.length) {
      if (attached) await this.#disconnect(container, Id);
      return;
    }
    if (HostConfig.NetworkMode === NO_NETWORK)
      invalidConfiguration("This machine was created without network and cannot get one; remove it to create it again with allowedDomains");
    const network = await this.#network(container);
    if (attached?.NetworkID !== network.Id) {
      // Left from a network that was removed while the machine was stopped.
      if (attached) await this.#disconnect(container, Id);
      await this.#engine.call("POST", `/networks/${network.Id}/connect`, { Container: Id });
    }
    const proxy = await startProxyContainer(this.#engine, this.#domains, { [PROXY_LABEL]: "" }, { name: PROXY_PREFIX + proxyKey(this.#domains) });
    const { Id: proxyId } = await this.#engine.call<{ Id: string }>("GET", `/containers/${proxy}/json`);
    for (const other of Object.keys(network.Containers)) if (other !== Id && other !== proxyId) await this.#disconnect(container, other);
    if (!(proxyId in network.Containers))
      await this.#engine.call("POST", `/networks/${network.Id}/connect`, { Container: proxyId, EndpointConfig: { Aliases: [PROXY_HOST] } });
  }

  async #network(name: string): Promise<Network> {
    const find = () => this.#engine.call<Network>("GET", `/networks/${name}`);
    return find().catch(async (error: unknown) => {
      if (!hasStatus(error, NOT_FOUND)) throw error;
      await createNetwork(this.#engine, name, { [MACHINE_LABEL]: "" }).catch((cause: unknown) => {
        if (!hasStatus(cause, CONFLICT)) throw cause;
      });
      return find();
    });
  }

  async #disconnect(network: string, container: string): Promise<void> {
    await this.#engine.send("POST", `/networks/${network}/disconnect`, { Container: container, Force: true });
  }

  async #removeNetwork(name: string): Promise<void> {
    const reply = await this.#engine.send("GET", `/networks/${name}`);
    if (reply.status === NOT_FOUND) return;
    // The stopped machine too, or it could not start on a new network.
    for (const container of [name, ...Object.keys((JSON.parse(reply.text) as Network).Containers)]) await this.#disconnect(name, container);
    await this.#engine.remove(`/networks/${name}`);
  }

  /** Removes the networks of stopped machines, so a proxy holds connections for running ones only, and proxies left without any. */
  #sweep(): void {
    if (Date.now() - this.#swept < SWEEP_MS) return;
    this.#swept = Date.now();
    void (async () => {
      const filters = encodeURIComponent(JSON.stringify({ label: [MACHINE_LABEL] }));
      const networks = await this.#engine.call<Network[]>("GET", `/networks?filters=${filters}`);
      for (const { Name } of networks) {
        const reply = await this.#engine.send("GET", `/containers/${Name}/json`);
        // A machine that is starting right now loses its network here and gets a new one when get() looks again.
        if (reply.status === NOT_FOUND || !(JSON.parse(reply.text) as Container).State.Running) await this.#removeNetwork(Name);
      }
      for (const { Id, Created, NetworkSettings } of await this.#listed({ label: [PROXY_LABEL] }))
        // One network is Docker's bridge; a proxy just created may not have its machine's yet.
        if (Object.keys(NetworkSettings.Networks).length === 1 && Date.now() - Created * 1000 > PROXY_GRACE_MS)
          await this.#engine.remove(`/containers/${Id}?force=true`);
    })().catch(() => undefined);
  }

  #listed(filters: Record<string, string[]>): Promise<Listed[]> {
    return this.#engine.call<Listed[]>("GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify(filters))}`);
  }

  /** Shows the machine is in use; false when it is stopping. */
  async #use(container: string): Promise<boolean> {
    return (await this.#asRoot(container, USE)).exitCode === 0;
  }

  #asRoot(container: string, script: string, ...args: string[]) {
    return new ContainerCommands({
      engine: this.#engine, root: "/", user: ROOT_USER,
      restart: () => Promise.reject(engineFailed("The machine stopped", undefined, { status: CONFLICT })),
    }).run(container, ["sh", "-c", script, "sh", ...args]);
  }
}

function removed(cause?: unknown): BeavorySandboxError {
  return sandboxUnavailable("The machine was removed; call get() to create a new one", cause);
}

interface MachineOptions {
  engine: Engine;
  container: string;
  beatMs: number;
  /** Added to every command started with spawn(). */
  env: Readonly<Record<string, string>>;
  /** Brings the machine up and marks it used; creates it only with `create`. */
  open(create: boolean): Promise<void>;
  /** Marks the running machine used; false when it is stopping. */
  use(): Promise<boolean>;
}

/** One process's hold on a named machine. Closing it ends the commands started through it; the machine lives on. */
class Machine implements Sandbox {
  readonly isolation = "container" as const;
  readonly location = "remote" as const;
  readonly root = HOME;
  readonly files: SandboxFiles;
  readonly #options: MachineOptions;
  readonly #commands: ContainerCommands;
  /** Commands and file operations under way: while there are any, the machine is shown to be in use. */
  #active = 0;
  #beating?: NodeJS.Timeout;
  #lastUse = 0;
  #started?: Promise<void>;
  #closed = false;

  constructor(options: MachineOptions) {
    this.#options = options;
    this.#commands = new ContainerCommands({
      engine: options.engine, root: HOME, user: USER, env: { HOME },
      restart: () => this.#open(false),
    });
    this.files = containerFiles((command, input) => this.#using(() => this.#commands.run(options.container, command, input)));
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
      const child = await this.#commands.spawn(this.#options.container, file, cwd, { ...options, env: { ...this.#options.env, ...options.env } });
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

  async #open(create: boolean): Promise<void> {
    await this.#options.open(create);
    this.#lastUse = Date.now();
  }

  /** Runs `work` while the machine is shown to be in use. */
  async #using<T>(work: () => Promise<T>): Promise<T> {
    if (this.#closed) throw sandboxClosed();
    await this.start();
    this.#hold();
    try {
      // A recent sign of life covers this call; the timer continues from there.
      if (Date.now() - this.#lastUse >= this.#options.beatMs) await this.#open(false);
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
      this.#options.use().then((used) => {
        if (used) this.#lastUse = Date.now();
      }, () => undefined);
    }, this.#options.beatMs).unref();
  }

  #release(): void {
    if (--this.#active) return;
    clearInterval(this.#beating);
    this.#beating = undefined;
  }
}
