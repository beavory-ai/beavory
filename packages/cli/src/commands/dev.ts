import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TessarCLIError, CLI_ERROR_CODE } from "../errors.js";

/** Runs a development script in a child process that loads TypeScript sources; resolves to its exit code. */
export function spawnRunner(cwd: string, script: string, args: readonly string[] = []): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", fileURLToPath(new URL(`../development/${script}`, import.meta.url)), ...args], {
      cwd, stdio: ["inherit", "inherit", "inherit", "ipc"], windowsHide: true,
    });
    const stop = () => { if (child.connected) child.send("shutdown", () => { }); };
    const message = (value: unknown) => { if (value === "shutdown") stop(); };
    process.on("SIGINT", stop); process.on("SIGTERM", stop);
    process.on("message", message);
    const detach = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); process.off("message", message); };
    child.once("error", error => { detach(); reject(error); });
    child.once("exit", code => { detach(); resolve(code ?? 1); });
  });
}

const DEV_RUNNER = "runner.js";

export async function runDev(cwd: string): Promise<void> {
  if (await spawnRunner(cwd, DEV_RUNNER) !== 0)
    throw new TessarCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "Development server exited unsuccessfully");
}
