import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { engineFailed, invalidConfiguration } from "../errors.js";
import { isInside } from "../options.js";
import type { SandboxExit, SandboxProcess, SandboxSpawnOptions } from "../types.js";
import type { Engine } from "./engine.js";
import { CONFLICT, hasStatus, NOT_FOUND } from "./network.js";
import { demux } from "./stream.js";

// runc starts every exec in its own session, so the wrapper's pid is the group kill() signals.
export const PID_DIRECTORY = "/tmp";
/** Starts the name of the files that hold a command's process id. */
export const PID_PREFIX = ".beavory-";
const WRAPPER = 'echo $$ > "$1" && shift && exec "$@"';
// Prints the real path of the directory $1 as commands see it, or fails when they cannot enter it.
const REAL_DIRECTORY = 'cd -- "$1" && pwd -P';
// Every process an exec starts inherits this variable; kill() also ends those that left the group (setsid, daemons).
// shortcut: a process that leaves the group and scrubs its environment, or makes it unreadable (prctl PR_SET_DUMPABLE 0), escapes kill() until close().
const EXEC_MARKER = "BEAVORY_EXEC";
const KILL_TRIES = 20;
const KILL_RETRY_SECONDS = 0.1;
// $1 is the marker, $2 the pid file (which the command may have deleted). Each pass retries the group too,
// in case the wrapper writes its pid file after the first pass; at least two passes run. It exits 1 when processes
// were still found in the last pass.
const KILL_SCRIPT = `marker="${EXEC_MARKER}=$1"
i=0; while [ $i -lt ${KILL_TRIES} ]; do
  found=; [ -s "$2" ] && kill -9 -"$(cat "$2")" 2>/dev/null && found=1
  for environ in /proc/[0-9]*/environ; do
    grep -qF "$marker" "$environ" 2>/dev/null || continue
    pid=\${environ#/proc/}; kill -9 "\${pid%/environ}" 2>/dev/null && found=1
  done
  [ -z "$found" ] && [ $i -gt 0 ] && exit 0; sleep ${KILL_RETRY_SECONDS}; i=$((i + 1))
done
exit 1`;
// Each kill() attempt waits this long for the kill exec and the command's exit.
const KILL_TIMEOUT_MS = 4_000;
// kill() rejects once the command outlives this many attempts.
const KILL_ATTEMPTS = 3;
// Between attempts, so a short engine hiccup does not use them all within milliseconds.
const KILL_PAUSE_MS = 500;
const SIGKILL_EXIT = 137;
const POLL_MS = 50;

export interface ContainerCommandsOptions {
  engine: Engine;
  /** The directory commands start in. */
  root: string;
  /** Starts a container again that Docker reports as stopped. */
  restart(container: string): Promise<void>;
  /** The user commands run as; default the container's. */
  user?: string;
  /** Added to the container's environment for every command. */
  env?: Readonly<Record<string, string>>;
}

export interface CommandResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number | null;
}

/** Runs commands in containers through Docker execs, and tracks them so they can be killed. */
export class ContainerCommands {
  /** Set by the owner once it removes the container: commands then count as killed. */
  closed = false;
  readonly running = new Set<SandboxProcess>();
  readonly #engine: Engine;
  readonly #root: string;
  readonly #restart: ContainerCommandsOptions["restart"];
  readonly #user?: string;
  readonly #env?: Readonly<Record<string, string>>;

  constructor({ engine, root, restart, user, env }: ContainerCommandsOptions) {
    this.#engine = engine;
    this.#root = root;
    this.#restart = restart;
    this.#user = user;
    this.#env = env;
  }

  /** Starts `file` in `cwd`, an absolute path from `commandDirectory`. */
  async spawn(container: string, file: string, cwd: string, options: SandboxSpawnOptions): Promise<SandboxProcess> {
    const marker = randomUUID();
    const pidFile = posix.join(PID_DIRECTORY, `${PID_PREFIX}${marker}.pid`);
    if (options.cwd !== undefined) await this.#checkDirectory(container, cwd, options.cwd);
    const exec = await this.#exec(container, ["sh", "-c", WRAPPER, "sh", pidFile, file, ...(options.args ?? [])], cwd, { env: { ...options.env, [EXEC_MARKER]: marker }, stdin: true });
    return this.#track(container, exec.id, exec.socket, ["sh", "-c", KILL_SCRIPT, "sh", marker, pidFile]);
  }

  /** Runs a short command to its end from the root, with `input` as its stdin. */
  async run(container: string, command: string[], input?: Uint8Array): Promise<CommandResult> {
    const { id, socket } = await this.#exec(container, command, this.#root, { stdin: Boolean(input?.length) });
    const { stdout, stderr } = demux(socket);
    const ended = new Promise<void>((done) => socket.once("close", done)).then(() => this.#exitOf(id));
    if (input?.length) {
      // Fails when the command ended without reading all of it; its exit code then says why.
      await this.#engine.write(socket, input).then(() => this.#engine.closeWrite(socket, () => this.#runs(id)), () => undefined);
    }
    const [out, err, exit] = await Promise.all([new Response(stdout).arrayBuffer(), new Response(stderr).arrayBuffer(), ended]);
    return { stdout: Buffer.from(out), stderr: Buffer.from(err), exitCode: exit.exitCode };
  }

  async #exec(container: string, command: string[], cwd: string, { env, stdin = false }: { env?: Readonly<Record<string, string>>; stdin?: boolean } = {}): Promise<{ id: string; socket: Socket }> {
    const create = () => this.#engine.call<{ Id: string }>("POST", `/containers/${container}/exec`, {
      AttachStdin: stdin, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: command, WorkingDir: cwd,
      ...(this.#user === undefined ? {} : { User: this.#user }),
      Env: Object.entries({ ...this.#env, ...env }).map(([name, value]) => `${name}=${value}`),
    });
    const { Id } = await create().catch(async (error: unknown) => {
      if (!hasStatus(error, CONFLICT)) throw error;
      await this.#restart(container);
      return create();
    });
    return { id: Id, socket: await this.#engine.upgrade(`/exec/${Id}/start`, { Detach: false, Tty: false }) };
  }

  /**
   * InvalidConfiguration unless commands can enter `cwd` and its real path stays inside root. Resolved in the container,
   * since links commands create there name container paths (and on Windows the host cannot read them at all).
   * shortcut: a command that swaps the directory for a link between this check and the exec starts outside root; it
   * could cd there anyway, so this keeps the contract for honest callers, not a boundary.
   */
  async #checkDirectory(container: string, cwd: string, given: string): Promise<void> {
    const { stdout, exitCode } = await this.run(container, ["sh", "-c", REAL_DIRECTORY, "sh", cwd]);
    if (exitCode === null) throw engineFailed(`Docker did not report whether spawn cwd ${given} is a directory`);
    if (exitCode !== 0) invalidConfiguration(`spawn cwd ${given} must be an existing directory commands can enter`);
    // pwd ends its output with one newline.
    if (!isInside(this.#root, stdout.toString().slice(0, -1), posix)) invalidConfiguration(`spawn cwd ${given} must be inside root`);
  }

  #track(container: string, id: string, socket: Socket, killCommand: string[]): SandboxProcess {
    const { stdout, stderr } = demux(socket);
    const exited = new Promise<void>((done) => socket.once("close", done)).then(() => this.#exitOf(id));
    let written = false;
    const closeInput = () => this.#engine.closeWrite(socket, written ? () => this.#runs(id) : undefined);
    const handle: SandboxProcess = {
      stdin: new WritableStream<Uint8Array>({
        // An empty write would read as end of input on a named pipe (see Engine.closeWrite).
        write: (chunk) => {
          if (!chunk.length) return;
          written = true;
          return this.#engine.write(socket, chunk);
        },
        // The command reads end of input and its output keeps flowing.
        close: closeInput,
        abort: closeInput,
      }),
      stdout,
      stderr,
      exited,
      // Runs even after the command exited: processes it left in the background still carry its marker.
      kill: async () => {
        for (let attempt = 0; attempt < KILL_ATTEMPTS; attempt++) {
          if (attempt > 0) await sleep(KILL_PAUSE_MS, undefined, { ref: false });
          let killer: Socket | undefined;
          let abandoned = false;
          // Whether every process is gone: the kill script ended them all, or the container itself is gone (close() or
          // removed). Any other failure (engine restarting, 5xx, paused container) proves nothing, even if the command
          // exited: processes it left in the background may live.
          const killed = this.#exec(container, killCommand, this.#root).then(async ({ id: killId, socket }) => {
            killer = socket;
            if (abandoned) socket.destroy();
            socket.on("error", () => undefined).resume();
            await new Promise<void>((done) => socket.once("close", done));
            return (await this.#exitOf(killId, () => abandoned)).exitCode === 0 || this.closed;
          }, (error: unknown) => this.closed || hasStatus(error, NOT_FOUND));
          const gone = killed.then((ended) => ended && exited.then(() => true));
          if (await Promise.race([gone, sleep(KILL_TIMEOUT_MS, false, { ref: false })])) return;
          // A hung kill exec must not keep its engine connection.
          abandoned = true;
          killer?.destroy();
        }
        throw engineFailed("The command's processes outlived kill()", undefined, { attempts: KILL_ATTEMPTS });
      },
    };
    this.running.add(handle);
    void exited.then(() => this.running.delete(handle));
    return handle;
  }

  async #runs(id: string): Promise<boolean> {
    return this.#engine.call<{ Running: boolean }>("GET", `/exec/${id}/json`).then(({ Running }) => Running, () => false);
  }

  /** The exit of an exec whose output has ended; Docker may record it a moment later. Polls until then or `abandoned()`. */
  async #exitOf(id: string, abandoned = () => false): Promise<SandboxExit> {
    for (; ;) {
      const exec = await this.#engine.call<{ Running: boolean; ExitCode: number | null }>("GET", `/exec/${id}/json`).catch(() => undefined);
      // close() removed the container, killing the process; otherwise the engine is gone and the exit unknown.
      // shortcut: a dockerd restart with live-restore drops the attach connection and fails this call while the process
      // lives, so `exited` (and kill()) report it gone; telling those apart needs the container's process list after the restart.
      if (exec === undefined) return { exitCode: this.closed ? SIGKILL_EXIT : null, signal: null };
      if (!exec.Running) return { exitCode: exec.ExitCode, signal: null };
      if (abandoned()) return { exitCode: null, signal: null };
      await sleep(POLL_MS);
    }
  }
}
