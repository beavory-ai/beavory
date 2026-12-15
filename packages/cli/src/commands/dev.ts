import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { CLI_ERROR_CODE, TessarCLIError } from "../errors.js";
import { runWatched, status } from "./watch.js";

const SERVER_RUNNER = "server-runner.js";
const SCRIPT_RUNNER = "script-runner.js";
const SOURCE_DIRECTORY = "src";
const DEFAULT_SCRIPT = "src/main.ts";

/** Runs a project script (src/main.ts by default), running it again when the source or .env changes. */
export async function runDev(cwd: string, file: string | undefined, print: (message: string) => void): Promise<void> {
  const path = resolve(cwd, file ?? DEFAULT_SCRIPT);
  if (!existsSync(path))
    throw new TessarCLIError(CLI_ERROR_CODE.INVALID_PROJECT, `File not found: ${relative(cwd, path).replaceAll("\\", "/")}`);
  print(status(`Running ${relative(cwd, path).replaceAll("\\", "/")}`));
  const outsideSource = relative(resolve(cwd, SOURCE_DIRECTORY), path).startsWith("..");
  await runWatched(cwd, SCRIPT_RUNNER, [path], print, outsideSource ? [path] : []);
}

/** Serves the default Tessar export of src/index.ts, restarting it when the source or .env changes. */
export function runServer(cwd: string, print: (message: string) => void): Promise<void> {
  return runWatched(cwd, SERVER_RUNNER, [], print);
}
