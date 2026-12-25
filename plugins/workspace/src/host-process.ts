import { execFile, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { SandboxExit, SandboxProcess } from "@beavory/sandbox";

const STOP_TIMEOUT_MS = 2_000;
const WINDOWS_SYSTEM_ROOT = "C:\\Windows";
const FORCE_KILL = "SIGKILL";
const NO_SUCH_PROCESS = "ESRCH";
const WINDOWS = process.platform === "win32";
const runFile = promisify(execFile);

export interface HostSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  shell?: string;
}

async function stopCommand(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  if (!WINDOWS) {
    try {
      process.kill(-child.pid, FORCE_KILL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== NO_SUCH_PROCESS) throw error;
    }
    return;
  }
  // shortcut: taskkill /t cannot reach a tree whose shell already exited; hold a Job Object if background work must die.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const taskkill = join(process.env.SystemRoot ?? WINDOWS_SYSTEM_ROOT, "System32", "taskkill.exe");
  try {
    await runFile(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
      windowsHide: true,
      timeout: STOP_TIMEOUT_MS,
    });
  } catch (error) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill(FORCE_KILL);
    throw error;
  }
}

/** Runs a command with the host's permissions, in its own process group on POSIX, behind the sandbox process shape. */
export function spawnHost(command: string, { cwd, env, shell }: HostSpawnOptions): SandboxProcess {
  const child = spawn(command, {
    cwd, env, shell: shell ?? true, detached: !WINDOWS, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  // A signal ends a host command with exitCode null, as it always has.
  const exited = new Promise<SandboxExit>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    // Commands read no input: stdin is closed, so writes go nowhere.
    stdin: new WritableStream(),
    stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
    exited,
    kill: async () => {
      await stopCommand(child);
      await exited.catch(() => { });
    },
  };
}
