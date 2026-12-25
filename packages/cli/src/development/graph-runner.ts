import { readFile, writeFile } from "node:fs/promises";
import { BeavoryCLIError, CLI_ERROR_CODE } from "../errors.js";
import { FAILED_EXIT_CODE, graphCommand, parseGraphCommand, type GraphModule } from "../graph/command.js";
import { loadProject, PROJECT_MODULE, type Project } from "./project.js";

const controller = new AbortController();
// A string reason, so a cancelled run records it as its message, as an Agent does.
const stop = (reason: string) => { if (!controller.signal.aborted) controller.abort("Stopped by " + reason); };
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop(signal));
// The CLI process forwards its own stop signals as a "shutdown" message, and its exit disconnects this process.
process.on("message", message => { if (message === "shutdown") stop("shutdown"); });
process.once("disconnect", () => stop("disconnect"));

const loadGraphModule = (): Promise<GraphModule> => import(PROJECT_MODULE.GRAPH).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
  throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "Install @beavory/graph in this project to run graphs", { cause: error });
});

let code = FAILED_EXIT_CODE;
let project: Project | undefined;
const flushed = (stream: NodeJS.WriteStream) => new Promise<void>(resolve => { stream.write("", () => resolve()); });
try {
  // Usage errors are reported before the project loads, so they never open its connections.
  parseGraphCommand(process.argv.slice(2));
  project = await loadProject();
  code = await graphCommand(project.beavory, loadGraphModule, process.argv.slice(2), {
    print: line => { console.log(line); },
    readFile: path => readFile(path, "utf8"),
    writeFile: (path, text) => writeFile(path, text),
    signal: controller.signal,
  });
} catch (error) {
  console.error(`beavory: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  try { await project?.beavory.shutdown(); }
  catch (error) { console.error(`beavory: ${error instanceof Error ? error.message : String(error)}`); code = FAILED_EXIT_CODE; }
  project?.dispose();
}
// Output written to pipes and terminals can still be queued; exit only once it is flushed.
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
// Beavory never closes developer-owned stores, so an open database connection would keep the process alive.
process.exit(code);
