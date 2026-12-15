import { runWatched } from "./watch.js";

const SERVER_RUNNER = "server-runner.js";

/** Serves the default Tessar export of src/index.ts, restarting it when the source or .env changes. */
export function runServer(cwd: string, print: (message: string) => void): Promise<void> {
  return runWatched(cwd, SERVER_RUNNER, [], print);
}
