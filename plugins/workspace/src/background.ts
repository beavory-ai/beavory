import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionHookHandle } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import type { SandboxProcess } from "@beavory/sandbox";
import { z } from "zod";
import { CommandOutput, readOutput } from "./command-output.js";
import { invalidConfiguration, BeavoryWorkspaceError } from "./errors.js";
import { DEFAULT_MAX_OUTPUT_BYTES, type ExecCommandOptions } from "./exec-command.js";

export const STOP_COMMAND = "stop_command";
export const COMMAND_OUTPUT = "command_output";
const DEFAULT_MAX_BACKGROUND_JOBS = 8;
const DEFAULT_MAX_BACKGROUND_OUTPUT_BYTES = 10 * 1024 * 1024;
const OUTPUT_DIRECTORY_PREFIX = "beavory-commands-";
const OUTPUT_EXTENSION = ".log";
const JOB_ID_PREFIX = "job-";
const TRUNCATED_NOTE = "\n[output truncated]\n";
const BACKGROUND_UNAVAILABLE = "BackgroundUnavailable";
const TOO_MANY_BACKGROUND_COMMANDS = "TooManyBackgroundCommands";
const UNKNOWN_BACKGROUND_COMMAND = "UnknownBackgroundCommand";
// How long stopping a job waits for the kill and its output to end; a process that left the command's group, or outlived
// a Windows shell, can hold the output open forever.
const STOP_TIMEOUT_MS = 2_000;

export interface BackgroundOptions {
  /** Background commands one Session may run at once. */
  maxBackgroundJobs?: number;
  /** Bytes written to a background command's output file before it is truncated. */
  maxBackgroundOutputBytes?: number;
}

interface Job {
  sessionId: string;
  running: boolean;
  stopped: boolean;
  exitCode: number | null;
  /** Both streams interleaved, as in the log file; command_output returns its tail. */
  output: CommandOutput;
  stop(): Promise<void>;
}

/** Background commands of every Session using this plugin; each Session sees and stops only its own. */
export class BackgroundCommands {
  readonly #owners = new Map<string, SessionHookHandle>();
  readonly #jobs = new Map<string, Job>();
  readonly #maxJobs: number;
  readonly #maxLogBytes: number;
  readonly #maxOutputBytes: number;
  /** The output tool's registered name, which exit messages and exec_command's description give the model. */
  readonly outputTool: string;
  /** One temporary output directory per Session, removed when it closes. */
  readonly #directories = new Map<string, Promise<string>>();
  #next = 0;

  /** `maxOutputBytes` is exec_command's: command_output keeps the same tail. `outputTool` names command_output in exit messages. */
  constructor({
    maxBackgroundJobs = DEFAULT_MAX_BACKGROUND_JOBS,
    maxBackgroundOutputBytes = DEFAULT_MAX_BACKGROUND_OUTPUT_BYTES,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  }: BackgroundOptions & Pick<ExecCommandOptions, "maxOutputBytes"> = {}, outputTool = COMMAND_OUTPUT) {
    if (!Number.isSafeInteger(maxBackgroundJobs) || maxBackgroundJobs < 1)
      invalidConfiguration("maxBackgroundJobs must be a positive safe integer");
    if (!Number.isSafeInteger(maxBackgroundOutputBytes) || maxBackgroundOutputBytes < 1)
      invalidConfiguration("maxBackgroundOutputBytes must be a positive safe integer");
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1)
      invalidConfiguration("maxOutputBytes must be a positive safe integer");
    this.#maxJobs = maxBackgroundJobs;
    this.#maxLogBytes = maxBackgroundOutputBytes;
    this.#maxOutputBytes = maxOutputBytes;
    this.outputTool = outputTool;
  }

  /** Tool contexts carry no Session, so `tool.before` records which Session made the call. */
  claim(toolExecutionId: string, session: SessionHookHandle | undefined): void {
    if (session) this.#owners.set(toolExecutionId, session);
  }

  #owner(toolExecutionId: string): SessionHookHandle {
    const session = this.#owners.get(toolExecutionId);
    this.#owners.delete(toolExecutionId);
    if (!session)
      throw new BeavoryWorkspaceError(BACKGROUND_UNAVAILABLE, "Background commands need a Session", { source: "tool" });
    return session;
  }

  async start(toolExecutionId: string, launch: () => Promise<SandboxProcess>): Promise<{ jobId: string }> {
    const session = this.#owner(toolExecutionId);
    if ([...this.#jobs.values()].filter((job) => job.sessionId === session.id && job.running).length >= this.#maxJobs)
      throw new BeavoryWorkspaceError(TOO_MANY_BACKGROUND_COMMANDS,
        `A Session can run at most ${this.#maxJobs} background commands`, { source: "tool" });
    let directory = this.#directories.get(session.id);
    if (!directory) this.#directories.set(session.id, directory = mkdtemp(join(tmpdir(), OUTPUT_DIRECTORY_PREFIX)));
    const jobId = JOB_ID_PREFIX + ++this.#next;
    const outputPath = join(await directory, jobId + OUTPUT_EXTENSION);
    const child = await launch();
    const file = createWriteStream(outputPath);
    // An I/O error (full disk, removed directory) loses only the log file; command_output keeps the output's tail.
    file.on("error", () => { });
    const output = new CommandOutput(this.#maxOutputBytes);
    const reading = new AbortController();
    let written = 0;
    const write = (chunk: Buffer) => {
      output.add("stdout", chunk);
      if (written >= this.#maxLogBytes) return;
      const part = chunk.subarray(0, this.#maxLogBytes - written);
      written += part.length;
      file.write(part);
      if (written >= this.#maxLogBytes) file.write(TRUNCATED_NOTE);
    };
    const exited = Promise.all([
      child.exited.catch(() => ({ exitCode: null })),
      readOutput(child.stdout, write, reading.signal).catch(() => { }),
      readOutput(child.stderr, write, reading.signal).catch(() => { }),
    ]).then(async ([{ exitCode }]) => {
      job.running = false;
      job.exitCode = exitCode;
      if (!job.stopped && !session.isDisposed())
        session.followUp(`Background command ${jobId} exited with code ${exitCode}. Read its output with ${this.outputTool}.`)
          .catch(() => { });
      await finished(file.end()).catch(() => { });
    });
    const job: Job = {
      sessionId: session.id,
      running: true,
      stopped: false,
      exitCode: null,
      output,
      stop: async () => {
        job.stopped = true;
        await Promise.race([child.kill().catch(() => { }).then(() => exited), delay(STOP_TIMEOUT_MS, undefined, { ref: false })]);
        reading.abort();
        await exited;
      },
    };
    // shortcut: finished jobs keep their output tail until the Session closes; evict old ones if Sessions run thousands of jobs.
    this.#jobs.set(jobId, job);
    return { jobId };
  }

  output(toolExecutionId: string, jobId: string): { output: string; truncated: boolean; running: boolean; exitCode: number | null } {
    const job = this.#job(toolExecutionId, jobId);
    if (!job)
      throw new BeavoryWorkspaceError(UNKNOWN_BACKGROUND_COMMAND, `No background command ${jobId}`, { source: "tool" });
    const { stdout, truncated } = job.output.finish();
    return { output: stdout, truncated, running: job.running, exitCode: job.exitCode };
  }

  #job(toolExecutionId: string, jobId: string): Job | undefined {
    const session = this.#owner(toolExecutionId);
    const job = this.#jobs.get(jobId);
    return job?.sessionId === session.id ? job : undefined;
  }

  async stop(toolExecutionId: string, jobId: string): Promise<void> {
    const job = this.#job(toolExecutionId, jobId);
    if (!job?.running)
      throw new BeavoryWorkspaceError(UNKNOWN_BACKGROUND_COMMAND, `No running background command ${jobId}`, { source: "tool" });
    await job.stop();
  }

  /** Stops a closed Session's commands and removes their output files. */
  async close(sessionId: string): Promise<void> {
    // A call another hook denied never reaches its tool; drop its claim here.
    for (const [id, session] of this.#owners) if (session.id === sessionId) this.#owners.delete(id);
    const jobs = [...this.#jobs].filter(([, job]) => job.sessionId === sessionId);
    for (const [jobId] of jobs) this.#jobs.delete(jobId);
    await Promise.all(jobs.filter(([, job]) => job.running).map(([, job]) => job.stop()));
    const directory = this.#directories.get(sessionId);
    this.#directories.delete(sessionId);
    if (directory) await rm(await directory, { recursive: true, force: true });
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.#directories.keys()].map((sessionId) => this.close(sessionId)));
  }
}

export function createStopCommand(commands: BackgroundCommands) {
  return defineTool({
    name: STOP_COMMAND,
    description: "Stop a running background command and every process it started.",
    inputSchema: z.object({
      jobId: z.string().min(1).describe("The jobId exec_command returned"),
    }),
    outputSchema: z.object({ stopped: z.string() }),
    async execute({ jobId }, { toolExecutionId }) {
      await commands.stop(toolExecutionId, jobId);
      return { stopped: jobId };
    },
  });
}

export function createCommandOutput(commands: BackgroundCommands) {
  return defineTool({
    name: COMMAND_OUTPUT,
    description: "Read the end of a background command's output (stdout and stderr together) and whether it is still running.",
    inputSchema: z.object({
      jobId: z.string().min(1).describe("The jobId exec_command returned"),
    }),
    outputSchema: z.object({ output: z.string(), truncated: z.boolean(), running: z.boolean(), exitCode: z.number().nullable() }),
    async execute({ jobId }, { toolExecutionId }) {
      return commands.output(toolExecutionId, jobId);
    },
  });
}
