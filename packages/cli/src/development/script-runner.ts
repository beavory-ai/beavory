import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";
import { registerSourceHooks } from "./project.js";

const SHUTDOWN_MESSAGE = "shutdown";

// The script owns its lifecycle; a stop request ends the process whatever the script holds open.
process.on("message", message => { if (message === SHUTDOWN_MESSAGE) process.exit(0); });
process.once("disconnect", () => process.exit(0));
// After the listeners: the IPC channel must not keep a finished script alive.
process.channel?.unref();

const file = pathToFileURL(resolve(process.argv[2]!));
try {
  if (existsSync(resolve(".env"))) loadEnvFile(resolve(".env"));
  registerSourceHooks(file);
  await import(file.href);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
