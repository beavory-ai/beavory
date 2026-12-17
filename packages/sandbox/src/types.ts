/** How strongly a sandbox separates commands from the host. */
export type SandboxIsolation = "process" | "container" | "microvm";
/** Whether commands see the host's project directory ("local") or their own filesystem ("remote"). */
export type SandboxLocation = "local" | "remote";

export interface SandboxSpawnOptions {
  args?: readonly string[];
  cwd?: string;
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
  /** Stops the process and every process it started; resolves once they are gone. */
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
  /** Resolves `file` through the sandbox's PATH; `cwd` defaults to root; `env` adds to the sandbox's base environment. Calls start() if needed. */
  spawn(file: string, options?: SandboxSpawnOptions): Promise<SandboxProcess>;
  close(): Promise<void>;
}
