import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type { ChildProcess } from "node:child_process";
import { styleText } from "node:util";
import { startRunner } from "./runner.js";

/** Changes within this window restart the runner once. */
const RELOAD_DEBOUNCE_MS = 100;
/** How long a runner may take to stop before it is killed. */
const RELOAD_SHUTDOWN_TIMEOUT_MS = 5000;
const SHUTDOWN_MESSAGE = "shutdown";
const SOURCE_DIRECTORY = "src";
const ENV_FILE = ".env";

/** CLI status lines, dimmed on a terminal so they stand apart from the script's own output. */
export const status = (message: string): string => styleText("dim", message);

/**
 * Runs a development script in a child process and restarts it when `src/` or `.env` changes.
 * A child that exits by itself leaves the loop waiting for the next change.
 * `files` are watched too, for an entry outside `src/`.
 * Resolves after SIGINT, SIGTERM, an IPC "shutdown" message or a disconnect, once the child has stopped.
 */
export function runWatched(cwd: string, script: string, args: readonly string[], print: (message: string) => void, files: readonly string[] = []): Promise<void> {
  return new Promise(resolve => {
    let child: { process: ChildProcess; exited: Promise<void>; expected: boolean } | undefined;
    let restarting: Promise<void> | undefined;
    let pending: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    let stopping = false;

    const start = () => {
      const process = startRunner(cwd, script, args);
      const current = { process, expected: false, exited: Promise.resolve() };
      current.exited = new Promise<void>(done => {
        const exit = (code: number | null) => {
          if (child === current) child = undefined;
          if (!current.expected && !stopping)
            print(status(code === 0 ? "Finished. Waiting for changes…" : `Exited with code ${code ?? 1}. Waiting for changes…`));
          done();
        };
        process.once("exit", exit);
        process.once("error", error => { console.error(error); exit(1); });
      });
      child = current;
    };
    // Asks the runner to shut down and kills it if it outlives the timeout.
    const stopChild = async () => {
      const current = child;
      if (!current) return;
      current.expected = true;
      if (current.process.connected) current.process.send(SHUTDOWN_MESSAGE, () => { });
      // SIGKILL: the server runner handles SIGTERM itself, so a plain kill() would not end it on POSIX.
      const kill = setTimeout(() => current.process.kill("SIGKILL"), RELOAD_SHUTDOWN_TIMEOUT_MS);
      await current.exited;
      clearTimeout(kill);
    };
    const restart = async (changed: string): Promise<void> => {
      if (restarting) { pending = changed; return; }
      restarting = (async () => {
        print(`\n${status(`Reloading (${changed})`)}`);
        await stopChild();
        if (!stopping) start();
      })();
      await restarting;
      restarting = undefined;
      if (pending !== undefined && !stopping) {
        const next = pending;
        pending = undefined;
        await restart(next);
      }
    };
    const changed = (path: string) => {
      if (stopping) return;
      clearTimeout(timer);
      timer = setTimeout(() => void restart(path), RELOAD_DEBOUNCE_MS);
    };

    const watchers: FSWatcher[] = [];
    const source = join(cwd, SOURCE_DIRECTORY);
    if (existsSync(source))
      watchers.push(watch(source, { recursive: true }, (_event, file) => {
        if (file) changed(`${SOURCE_DIRECTORY}/${file.replaceAll("\\", "/")}`);
      }));
    watchers.push(watch(cwd, (_event, file) => { if (file === ENV_FILE) changed(ENV_FILE); }));
    // A file's directory, not the file: editors that save by renaming would end a watch on the file itself.
    for (const path of files)
      watchers.push(watch(dirname(path), (_event, file) => {
        if (file === basename(path)) changed(relative(cwd, path).replaceAll("\\", "/"));
      }));

    const stop = async () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
      detach();
      await restarting;
      await stopChild();
      resolve();
    };
    const message = (value: unknown) => { if (value === SHUTDOWN_MESSAGE) void stop(); };
    const signal = () => void stop();
    process.on("SIGINT", signal); process.on("SIGTERM", signal);
    process.on("message", message); process.on("disconnect", signal);
    const detach = () => {
      process.off("SIGINT", signal); process.off("SIGTERM", signal);
      process.off("message", message); process.off("disconnect", signal);
    };
    start();
  });
}
