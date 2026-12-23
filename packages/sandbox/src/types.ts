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

export interface SandboxFiles {
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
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
