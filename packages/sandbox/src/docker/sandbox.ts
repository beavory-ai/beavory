import { createSecureContext } from "node:tls";
import { invalidConfiguration } from "../errors.js";
import { domainRules, nonEmptyString, positiveInteger } from "../options.js";
import type { Sandbox, SandboxFiles, SandboxLocation, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import { Engine, type RemoteEngine } from "./engine.js";
import { NamedSandbox } from "./named.js";
import { ProjectSandbox } from "./project.js";

interface CommonOptions {
  /** Shell commands that install more than the Python, Node.js, git and compiler every sandbox has, such as `apt-get update && apt-get install -y ffmpeg`. Each Docker runs them once, as root, and keeps their text, so keep secrets out. */
  setup?: string;
  /** Hosts commands may reach through a proxy container; `*.example.com` matches subdomains, `*` every host on the public internet. An empty list means no network. Default none with `root`, `*` with `name`. */
  allowedDomains?: readonly string[];
  /** Hosts commands may not reach although `allowedDomains` matches them; `*.example.com` matches subdomains. */
  deniedDomains?: readonly string[];
  /** Environment variables of every command; those given to spawn() override them. Commands can read them all, so keep secrets out. */
  env?: Readonly<Record<string, string>>;
  /** Memory limit in bytes. Default 1 GiB. */
  memoryBytes?: number;
  /** Most processes the sandbox may run at once. Default 512. */
  pidsLimit?: number;
  /** Processors the sandbox may use, such as 0.5. No limit by default. */
  cpus?: number;
  /** Unix socket path or Windows named pipe; default /var/run/docker.sock, or //./pipe/docker_engine on Windows. */
  socketPath?: string;
}

interface ProjectOptions {
  /** Work on this directory of the machine running your code, mounted read-write. The sandbox ends with your process. Give `root` or `name`. */
  root: string;
  /** Files and directories under root hidden from commands, added to the defaults. Relative paths start at root. */
  denyRead?: readonly string[];
}

interface NamedOptions {
  /** Work in a sandbox of this name with its own files, such as one per user. It outlives your process: the same name on the same Docker is the same sandbox. Give `root` or `name`. */
  name: string;
  /** Most named sandboxes running at once on this Docker, over every process that uses it. Default 20. */
  maxRunning?: number;
  /** How long a start waits for a place among `maxRunning` before it rejects SandboxCapacity. Default 60 seconds. */
  waitMs?: number;
  /** A sandbox nobody used for this long stops, keeping its files and installed software. Default 5 minutes, at least 10 seconds; false keeps it running. */
  idleMs?: number | false;
  /** Another machine whose Docker runs the sandbox, instead of `socketPath`. Needs `ca`, `cert` and `key`. */
  host?: string;
  /** Port of Docker on `host`. Default 2376. */
  port?: number;
  /** Certificate of the authority that signed the certificate of `host`, in PEM format. */
  ca?: string | Buffer;
  /** This client's certificate for `host`, in PEM format. */
  cert?: string | Buffer;
  /** Private key of `cert`, in PEM format. */
  key?: string | Buffer;
}

type Without<T> = { [K in keyof T]?: undefined };
export type DockerSandboxOptions = CommonOptions & ((ProjectOptions & Without<NamedOptions>) | (NamedOptions & Without<ProjectOptions>));

const DEFAULT_MEMORY_BYTES = 1024 ** 3;
const DEFAULT_PIDS_LIMIT = 512;
const DEFAULT_SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const DEFAULT_PORT = 2376;
const MAX_PORT = 65_535;
const NANO_CPUS = 1e9;
// Agents install packages and fetch what a task needs; the proxy keeps private networks out.
const ANY_DOMAIN = ["*"];
const NAMED_ONLY = ["maxRunning", "waitMs", "idleMs", "host", "port", "ca", "cert", "key"] as const;

/** Where Docker is. Whoever controls it controls its machine, so another machine is reached with certificates only. */
function engineTarget({ socketPath, host, port, ca, cert, key }: DockerSandboxOptions): string | RemoteEngine {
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

/** What both kinds of sandbox are made of, once checked. */
export interface ContainerSettings {
  engine: Engine;
  setup?: string;
  domains: ReturnType<typeof domainRules>;
  env: Readonly<Record<string, string>>;
  /** Docker's HostConfig fields for memory, processes and processors. */
  limits: Record<string, unknown>;
}

function containerSettings(options: DockerSandboxOptions): ContainerSettings {
  const { setup, allowedDomains = options.name === undefined ? undefined : ANY_DOMAIN, deniedDomains, memoryBytes, pidsLimit, cpus, env = {} } = options;
  if (cpus !== undefined && !(Number.isFinite(cpus) && cpus > 0)) invalidConfiguration("sandbox.cpus must be a positive number");
  if (env === null || typeof env !== "object" || Object.entries(env).some(([name, value]) => !name || /[=\0]/.test(name) || typeof value !== "string" || value.includes("\0")))
    invalidConfiguration("sandbox.env must map variable names to strings");
  return {
    ...(setup === undefined ? {} : { setup: nonEmptyString(setup, setup, "setup") }),
    domains: domainRules(allowedDomains, deniedDomains),
    env: { ...env },
    limits: {
      Memory: positiveInteger(memoryBytes, DEFAULT_MEMORY_BYTES, "memoryBytes"),
      PidsLimit: positiveInteger(pidsLimit, DEFAULT_PIDS_LIMIT, "pidsLimit"),
      ...(cpus === undefined ? {} : { NanoCpus: Math.ceil(cpus * NANO_CPUS) }),
    },
    engine: new Engine(engineTarget(options)),
  };
}

/**
 * Runs commands in a Docker container: with `root` on a directory of this machine, for as long as this process runs;
 * with `name` in a sandbox that keeps its own files and is shared by every process that uses the same Docker.
 */
export class DockerSandbox implements Sandbox {
  readonly isolation = "container" as const;
  /** "local" with `root`, "remote" with `name`. */
  readonly location: SandboxLocation;
  readonly root: string;
  /** Only with `root`. */
  readonly hostRoot?: string;
  readonly files: SandboxFiles;
  readonly #sandbox: ProjectSandbox | NamedSandbox;

  constructor(options: DockerSandboxOptions) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) invalidConfiguration("DockerSandbox options must be an object");
    if ((options.root === undefined) === (options.name === undefined))
      invalidConfiguration("DockerSandbox needs either root, a directory to work on, or name, a sandbox with files of its own");
    if (options.name === undefined) {
      const extra = NAMED_ONLY.find((option) => options[option] !== undefined);
      if (extra) invalidConfiguration(`sandbox.${extra} needs name instead of root${extra === "host" ? ": Docker on another machine cannot reach a directory of this one" : ""}`);
      const project = new ProjectSandbox(containerSettings(options), options);
      this.#sandbox = project;
      this.hostRoot = project.hostRoot;
    } else {
      if (options.denyRead !== undefined) invalidConfiguration("sandbox.denyRead needs root instead of name");
      this.#sandbox = new NamedSandbox(containerSettings(options), options);
    }
    ({ location: this.location, root: this.root, files: this.files } = this.#sandbox);
  }

  start(): Promise<void> {
    return this.#sandbox.start();
  }

  spawn(file: string, options?: SandboxSpawnOptions): Promise<SandboxProcess> {
    return this.#sandbox.spawn(file, options);
  }

  /** Ends the commands started through this object. A named sandbox lives on for its other users and stops once unused. */
  close(): Promise<void> {
    return this.#sandbox.close();
  }

  /** Stops a named sandbox for everyone, keeping its files; the next command starts it again. With `root`, the same as close(). */
  stop(): Promise<void> {
    return this.#sandbox instanceof NamedSandbox ? this.#sandbox.stop() : this.close();
  }

  /** Closes this object and deletes a named sandbox with everything in it, also one that never started. With `root`, the same as close(): the directory stays. */
  remove(): Promise<void> {
    return this.#sandbox instanceof NamedSandbox ? this.#sandbox.remove() : this.close();
  }
}
