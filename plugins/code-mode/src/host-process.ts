import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { SandboxExit, SandboxProcess } from "@beavory/sandbox";

const FORCE_KILL = "SIGKILL";

/** Runs this Node binary on the host with an empty environment, behind the sandbox process shape. */
export function spawnNode(args: readonly string[]): SandboxProcess {
  const child = spawn(process.execPath, args, { env: {}, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  // A signal ends the child with exitCode null, as it always has on the host.
  const exited = new Promise<SandboxExit>((resolve, reject) => {
    // `on`, not `once`: a later error (a kill that fails after a spawn error) must not crash the host.
    child.on("error", reject);
    child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return {
    stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as ReadableStream<Uint8Array>,
    exited,
    // --permission stops the child from starting processes, so killing it ends the tree.
    kill: async () => {
      child.kill(FORCE_KILL);
      await exited.catch(() => { });
    },
  };
}
