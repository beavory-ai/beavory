/** How strongly a sandbox separates commands from the host. */
export type SandboxIsolation = "process" | "container" | "microvm";
/** Whether commands see the host's project directory ("local") or their own filesystem ("remote"). */
export type SandboxLocation = "local" | "remote";

export interface SandboxSpawnOptions {
  args?: readonly string[];
  /** Where the command starts: relative to root, or absolute inside it. Default root. Outside root, or not an existing directory, spawn() rejects InvalidConfiguration. */
  cwd?: string;
  /** Added to the sandbox's base environment, overriding names it shares. */
  env?: Readonly<Record<string, string>>;
}

/** How a process ended. A process killed by a signal reports `exitCode` 128 + the signal number and `signal: null` (as shells do), at every isolation level. */
export interface SandboxExit {
  exitCode: number | null;
  signal: string | null;
}

export interface SandboxProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<SandboxExit>;
  /** Stops the process and every process it started; resolves once they are gone, and rejects (DockerSandbox: SandboxEngineFailed) when it cannot tell. */
  kill(): Promise<void>;
}

export interface SandboxFileInfo {
  /** The absolute path with links resolved. */
  path: string;
  type: "file" | "directory" | "other";
  /** In bytes. */
  size: number;
  /** When the content last changed, as an ISO time. */
  modified: string;
}

/**
 * The sandbox's files as its commands see them; relative paths start at root. Failures carry a `code` as Node's file
 * system errors do: ENOENT, EEXIST, EISDIR, EACCES, or EIO for any other.
 */
export interface SandboxFiles {
  /** undefined when nothing is there. */
  stat(path: string): Promise<SandboxFileInfo | undefined>;
  /** The whole file, or at most `length` bytes from `offset`. */
  read(path: string, range?: { offset: number; length: number }): Promise<Uint8Array>;
  /** Replaces the file in one step, keeping its permissions, and creates missing parent directories. With `create`, rejects EEXIST when something is there. */
  write(path: string, data: Uint8Array, options?: { create?: boolean }): Promise<void>;
}

export interface Sandbox {
  readonly isolation: SandboxIsolation;
  readonly location: SandboxLocation;
  /** The project directory as commands see it. */
  readonly root: string;
  /** The same directory on the host; required when location is "local". */
  readonly hostRoot?: string;
  /** Required when location is "remote". */
  readonly files?: SandboxFiles;
  /** Idempotent; concurrent calls share one start. */
  start(): Promise<void>;
  /**
   * Starts `file`, found through the sandbox's PATH, in `cwd` with the base environment plus `env`. Calls start() if needed.
   * A program that is not found exits 127; a `file` that is empty or starts with `-`, or a bad `cwd`, rejects
   * InvalidConfiguration before anything starts. After close() it rejects SandboxClosed, before any other check.
   */
  spawn(file: string, options?: SandboxSpawnOptions): Promise<SandboxProcess>;
  /** Kills running commands and releases what the sandbox holds. Idempotent; afterwards start(), spawn() and `files` reject SandboxClosed. */
  close(): Promise<void>;
}

export interface SandboxInfo {
  name: string;
  status: "running" | "stopped";
  /** When a stopped sandbox was last running, as an ISO time; the current time for a running one. */
  lastUsedAt: string;
}

/**
 * Named sandboxes that outlive the process using them, such as one per user. Every process asking for a name gets the
 * same sandbox, whose files and installed software survive a stop. Check your own with `sandboxProviderConformance`
 * from `@beavory/sandbox/testing`.
 */
export interface SandboxProvider {
  /**
   * The sandbox of this name, created or started again when needed, and started once this resolves. close() on it ends
   * the commands started through it and leaves the sandbox to its other users; an unused one may stop by itself, and
   * using it again starts it.
   */
  get(name: string): Promise<Sandbox>;
  /** Stops it now, ending its commands and keeping its files and installed software. Resolves for an unknown name too. */
  stop(name: string): Promise<void>;
  /** Deletes it with everything in it. Resolves for an unknown name too. */
  remove(name: string): Promise<void>;
  /** A page of the sandboxes; pass `nextCursor` back as `cursor` for the next one. */
  list(options?: { limit?: number; cursor?: string }): Promise<{ items: SandboxInfo[]; nextCursor?: string }>;
}
