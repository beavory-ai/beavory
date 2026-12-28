import { win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createTool } from "@beavory/core/tool";
import type { Sandbox, SandboxProcess } from "@beavory/sandbox";
import { z } from "zod";
import type { BackgroundCommands } from "./background.js";
import { CommandOutput, readOutput, replaceNul } from "./command-output.js";
import { invalidConfiguration, BeavoryWorkspaceError } from "./errors.js";
import { spawnHost } from "./host-process.js";
import type { ScopedSandboxes } from "./scoped-sandboxes.js";
import { resolveWorkspaceRoot } from "./workspace.js";

export const EXEC_COMMAND = "exec_command";
const INVALID_COMMAND = "InvalidCommand";
// Installing packages and running tests often take longer than half a minute.
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TIMEOUT_MS = 600_000;
// What the `timeout` program reports for a command it stopped.
const TIMEOUT_EXIT = 124;
const SECOND_MS = 1_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const POSIX_SHELL = "/bin/sh";
const WINDOWS_SHELL = "cmd.exe";
const SYSTEM_NAMES: Partial<Record<NodeJS.Platform, string>> = { win32: "Windows", darwin: "macOS", linux: "Linux" };
const SHELL_COMMAND_FLAG = "-c";
// Progress sends gathered reads once they reach this many bytes, or after this delay, so stream consumers get few events.
const PROGRESS_PIECE_BYTES = 8 * 1024;
const PROGRESS_DELAY_MS = 100;
// How long output may keep arriving after the command exits before the tool stops reading what a background process holds open.
const OUTPUT_DRAIN_MS = 500;
// Only what shells and common tools need to start; secrets stay with the host.
const INHERITED_ENV = process.platform === "win32"
  ? ["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH"]
  : ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR"];

export interface ExecCommandOptions {
  /** Run commands on the host from this directory. Set exactly one of root and sandbox. */
  root?: string;
  /** Run commands in this sandbox from its root. */
  sandbox?: Sandbox;
  shell?: string;
  /** How long a command may run when the model sets no timeoutSeconds. Default 2 minutes. */
  timeoutMs?: number;
  /** The most the model may ask for with timeoutSeconds. Default 10 minutes, or timeoutMs when that is longer. */
  maxTimeoutMs?: number;
  maxOutputBytes?: number;
  /** Extra variables for the command; on the host only basic host variables are inherited, in a sandbox it adds to the sandbox's own. */
  env?: Record<string, string>;
}

function commandEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  for (const name of INHERITED_ENV)
    if (process.env[name] !== undefined) inherited[name] = process.env[name];
  return { ...inherited, ...env };
}

/** Which shell and system commands meet, for the model: the same command differs between cmd.exe and sh. */
function describeEnvironment(sandbox: Sandbox | undefined, shell: string | undefined, scoped: boolean): string {
  // Which sandbox is known only once a Session calls.
  if (scoped) return `${shell ?? POSIX_SHELL} in a sandbox`;
  const system = SYSTEM_NAMES[process.platform] ?? process.platform;
  if (sandbox) {
    const place = sandbox.isolation === "process" ? `on ${system}` : sandbox.isolation === "container" ? "in a Linux container" : "in a virtual machine";
    return `${shell ?? POSIX_SHELL} ${place}`;
  }
  return `${shell ?? (process.platform === "win32" ? win32.basename(process.env.ComSpec ?? WINDOWS_SHELL) : POSIX_SHELL)} on ${system}`;
}

const OUTPUT_STREAMS = ["stdout", "stderr"] as const;
const commandResult = z.object({
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.number().nullable(),
  truncated: z.boolean(),
});
const backgroundResult = z.union([commandResult, z.object({ jobId: z.string() })]);
type CommandResult = z.infer<typeof commandResult>;
// The start of the output as it arrives (see outputProgress), while the result keeps its end.
const commandProgress = z.object({ stream: z.enum(OUTPUT_STREAMS), text: z.string() });
type OutputStream = (typeof OUTPUT_STREAMS)[number];

/** Reports the first `maxBytes` of a command's output, the most its result keeps; later output reaches only the result. */
function outputProgress(maxBytes: number, report: (progress: z.input<typeof commandProgress>) => void) {
  let left = maxBytes;
  let pending = 0;
  let timer: NodeJS.Timeout | undefined;
  // Each stream keeps its own decoder, so a character split between reads is reported whole.
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const texts = { stdout: "", stderr: "" };
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = 0;
    for (const stream of OUTPUT_STREAMS) {
      if (texts[stream]) report({ stream, text: texts[stream] });
      texts[stream] = "";
    }
  };
  return {
    add(stream: OutputStream, chunk: Buffer): void {
      if (left === 0) return;
      const part = chunk.subarray(0, left);
      left -= part.length;
      pending += part.length;
      texts[stream] += replaceNul(decoders[stream].decode(part, { stream: true }));
      if (pending >= PROGRESS_PIECE_BYTES || left === 0) flush();
      else timer ??= setTimeout(flush, PROGRESS_DELAY_MS);
    },
    /** Sends what is gathered, with an incomplete character at the end of output as the result shows it, and stops. */
    end(): void {
      if (left > 0) for (const stream of OUTPUT_STREAMS) texts[stream] += decoders[stream].decode();
      left = 0;
      flush();
    },
  };
}

const commandInput = (timeoutMs: number, maxTimeoutMs: number) => z.object({
  command: z.string().min(1).describe("Shell command to run from the workspace root"),
  reason: z.string().trim().min(1).describe("Briefly explain why this command is needed"),
  timeoutSeconds: z.int().positive().max(Math.ceil(maxTimeoutMs / SECOND_MS)).optional()
    .describe(`Stop the command after this many seconds, defaults to ${timeoutMs / SECOND_MS}; set it higher for long installs, builds and tests`),
});
const withBackground = (input: ReturnType<typeof commandInput>, outputTool: string) => input.extend({
  background: z.boolean().optional().describe(`Run without waiting; read its output with ${outputTool}, and you are told when it exits`),
});

export function createExecCommand({
  root,
  sandbox,
  shell,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxTimeoutMs = Math.max(DEFAULT_MAX_TIMEOUT_MS, timeoutMs),
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  env,
}: ExecCommandOptions, background?: BackgroundCommands, sandboxes?: ScopedSandboxes) {
  if (!sandboxes && (root === undefined) === (sandbox === undefined))
    invalidConfiguration("exec_command needs exactly one of root or sandbox");
  if (sandbox !== undefined && (sandbox === null || typeof sandbox.spawn !== "function"))
    invalidConfiguration("sandbox must implement the Sandbox interface");
  const cwd = root === undefined ? undefined : resolveWorkspaceRoot(root);
  if (shell !== undefined && (typeof shell !== "string" || !shell.trim() || shell.includes("\0")))
    invalidConfiguration("shell must be a shell executable name or path");
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS)
    invalidConfiguration(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
  if (!Number.isInteger(maxTimeoutMs) || maxTimeoutMs < timeoutMs || maxTimeoutMs > MAX_TIMEOUT_MS)
    invalidConfiguration(`maxTimeoutMs must be an integer between timeoutMs and ${MAX_TIMEOUT_MS}`);
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1)
    invalidConfiguration("maxOutputBytes must be a positive safe integer");
  if (env !== undefined && (env === null || typeof env !== "object" || Array.isArray(env)
    || Object.values(env).some((value) => typeof value !== "string" || value.includes("\0"))))
    invalidConfiguration("env must map variable names to strings without NUL bytes");
  const hostEnv = commandEnv(env);
  // The sandbox owns the base environment; only the configured variables are added.
  const launch = async (command: string, toolExecutionId: string, signal: AbortSignal): Promise<SandboxProcess> => {
    const spawnIn = (target: Sandbox) => target.spawn(shell ?? POSIX_SHELL, { args: [SHELL_COMMAND_FLAG, command], env });
    const child = sandboxes ? await sandboxes.use(toolExecutionId, signal, spawnIn)
      : sandbox ? await spawnIn(sandbox)
        : spawnHost(command, { cwd: cwd!, env: hostEnv, shell });
    // Commands read no input.
    void child.stdin.close().catch(() => { });
    return child;
  };

  const inputSchema = commandInput(timeoutMs, maxTimeoutMs);

  return createTool({
    name: EXEC_COMMAND,
    exclusive: true,
    description: `Run a shell command in the workspace and wait for it to exit. Commands run with ${describeEnvironment(sandbox, shell, sandboxes !== undefined)}. `
      + "Returns stdout, stderr and the exit code. Keeps the end of long output."
      + (background ? ` Set background to return at once with a jobId; read its output with ${background.outputTool}; you are told when it exits.` : ""),
    inputSchema: (background ? withBackground(inputSchema, background.outputTool) : inputSchema) as ReturnType<typeof withBackground>,
    outputSchema: (background ? backgroundResult : commandResult) as typeof backgroundResult,
    progressSchema: commandProgress,
    async execute({ command, reason, timeoutSeconds, background: detach }, { signal, toolExecutionId, progress }) {
      signal.throwIfAborted();
      if (typeof command !== "string" || !command.trim() || command.includes("\0"))
        throw new BeavoryWorkspaceError(INVALID_COMMAND, "A shell command without NUL bytes is required", { source: "tool" });
      if (typeof reason !== "string" || !reason.trim())
        throw new BeavoryWorkspaceError(INVALID_COMMAND, "A reason for running the command is required", { source: "tool" });

      if (detach && background) return background.start(toolExecutionId, () => launch(command, toolExecutionId, signal));
      const limitMs = timeoutSeconds === undefined ? timeoutMs : Math.min(timeoutSeconds * SECOND_MS, maxTimeoutMs);
      const child = await launch(command, toolExecutionId, signal);
      return new Promise<CommandResult>((resolve, reject) => {
        const output = new CommandOutput(maxOutputBytes);
        const reading = new AbortController();
        let stopping = false;
        const reported = outputProgress(maxOutputBytes, progress);
        const cleanup = () => {
          clearTimeout(timer);
          reported.end();
          signal.removeEventListener("abort", abort);
        };
        const stop = (settle: () => void) => {
          if (stopping) return;
          stopping = true;
          cleanup();
          const close = () => {
            reading.abort();
            settle();
          };
          void child.kill().then(close, close);
        };
        const abort = () => stop(() => reject(signal.reason));
        // A result and not an error: what the command printed tells slow from stuck, and error messages also go to traces.
        const timer = setTimeout(() => stop(() => {
          const { stdout, stderr, truncated } = output.finish();
          const note = `[Stopped after ${limitMs / SECOND_MS} seconds. timeoutSeconds allows up to ${maxTimeoutMs / SECOND_MS}.]`;
          resolve({ stdout, stderr: stderr && !stderr.endsWith("\n") ? `${stderr}\n${note}` : stderr + note, exitCode: TIMEOUT_EXIT, truncated });
        }), limitMs);
        signal.addEventListener("abort", abort, { once: true });
        // The signal may have fired while the sandbox started the process.
        if (signal.aborted) abort();
        const reads = Promise.all(OUTPUT_STREAMS.map((stream) => readOutput(child[stream], (chunk) => {
          output.add(stream, chunk);
          reported.add(stream, chunk);
        }, reading.signal)));
        const fail = (error: unknown) => stop(() => reject(error));
        reads.catch(fail);
        child.exited.then(async ({ exitCode }) => {
          // A process the command left in the background (`npm start &`) may hold the output open: it does not delay the result.
          await Promise.race([reads, delay(OUTPUT_DRAIN_MS, undefined, { ref: false })]).catch(() => { });
          if (stopping) return;
          stopping = true;
          cleanup();
          const result = { ...output.finish(), exitCode };
          const done = () => {
            reading.abort();
            resolve(result);
          };
          // The tool waits for the command, so processes it left in the background end with it.
          void child.kill().then(done, done);
        }, fail);
      });
    },
  });
}
