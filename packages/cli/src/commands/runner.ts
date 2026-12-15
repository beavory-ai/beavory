import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Starts a development script in a child process that loads TypeScript sources, sharing this terminal and an IPC channel. */
export function startRunner(cwd: string, script: string, args: readonly string[] = []): ChildProcess {
  // TypeScript loading is experimental in Node; its warning would repeat on every restart.
  return spawn(process.execPath, ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", fileURLToPath(new URL(`../development/${script}`, import.meta.url)), ...args], {
    cwd, stdio: ["inherit", "inherit", "inherit", "ipc"], windowsHide: true,
  });
}

/** Runs a development script once; resolves to its exit code. */
export function spawnRunner(cwd: string, script: string, args: readonly string[] = []): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = startRunner(cwd, script, args);
    const stop = () => { if (child.connected) child.send("shutdown", () => { }); };
    const message = (value: unknown) => { if (value === "shutdown") stop(); };
    process.on("SIGINT", stop); process.on("SIGTERM", stop);
    process.on("message", message);
    const detach = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); process.off("message", message); };
    child.once("error", error => { detach(); reject(error); });
    child.once("exit", code => { detach(); resolve(code ?? 1); });
  });
}
