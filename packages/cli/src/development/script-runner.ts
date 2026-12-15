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

// The script sees the argv it would see under `node <file>`: the starter sends argv.slice(2) to the model as its prompt.
const [entry] = process.argv.splice(2, 1);
process.argv[1] = resolve(entry!);
const file = pathToFileURL(process.argv[1]);
try {
  if (existsSync(resolve(".env"))) loadEnvFile(resolve(".env"));
  registerSourceHooks(file);
  await import(file.href);
} catch (error) {
  // A syntax error's stack is Node's loader internals: keep the location, the source line and the message.
  if (error instanceof SyntaxError && error.stack)
    console.error(error.stack.split(/\n\s+at /)[0]!.replaceAll(pathToFileURL(process.cwd()).href + "/", "").trimEnd());
  else console.error(error);
  process.exitCode = 1;
}
