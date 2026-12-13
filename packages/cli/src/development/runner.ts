import { TessarCLIError, CLI_ERROR_CODE } from "../errors.js";
import { loadProject, PROJECT_MODULE, type Project } from "./project.js";

let host: { shutdown(): Promise<void> } | undefined;
let project: Project | undefined;
let closing = false;
let disposal: Promise<void> | undefined;
const shutdown = () => {
  closing = true;
  return disposal ??= (async () => {
    try { await host?.shutdown(); }
    finally {
      try { await project?.tessar.shutdown(); }
      finally { project?.dispose(); if (process.connected) process.disconnect(); }
    }
  })();
};

process.on("message", message => { if (message === "shutdown") { closing = true; if (host) void shutdown().catch(fail); } });
process.once("SIGINT", () => { closing = true; if (host) void shutdown().catch(fail); });
process.once("SIGTERM", () => { closing = true; if (host) void shutdown().catch(fail); });
process.once("disconnect", () => { closing = true; if (host) void shutdown().catch(fail); });
function fail(error: unknown): void { console.error(error); process.exitCode = 1; }

try {
  project = await loadProject();
  if (!closing) {
    const { startSelfHost } = await import(PROJECT_MODULE.SELF_HOST).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
      throw new TessarCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "Upgrade @tessar/server to a version compatible with this CLI");
    });
    const server = await startSelfHost(project.tessar);
    host = server;
    console.log(`Tessar listening at ${server.url}`);
  }
  if (closing) await shutdown();
} catch (error) {
  fail(error);
  await shutdown().catch(fail);
}
