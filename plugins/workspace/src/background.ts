import type { ChildProcessByStdio } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { SessionHookHandle } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { z } from "zod";
import { invalidConfiguration, TessarWorkspaceError } from "./errors.js";

export const STOP_COMMAND = "stop_command";
const DEFAULT_MAX_BACKGROUND_JOBS = 8;
const DEFAULT_MAX_BACKGROUND_OUTPUT_BYTES = 10 * 1024 * 1024;
const OUTPUT_DIRECTORY_PREFIX = "tessar-commands-";
const OUTPUT_EXTENSION = ".log";
const JOB_ID_PREFIX = "job-";
const TRUNCATED_NOTE = "\n[output truncated]\n";
const BACKGROUND_UNAVAILABLE = "BackgroundUnavailable";
const TOO_MANY_BACKGROUND_COMMANDS = "TooManyBackgroundCommands";
const UNKNOWN_BACKGROUND_COMMAND = "UnknownBackgroundCommand";

export interface BackgroundOptions {
  /** Background commands one Session may run at once. */
  maxBackgroundJobs?: number;
  /** Bytes written to a background command's output file before it is truncated. */
  maxBackgroundOutputBytes?: number;
}

type Child = ChildProcessByStdio<null, Readable, Readable>;
interface Job {
  sessionId: string;
  stopped: boolean;
  stop(): Promise<void>;
}

/** Background commands of every Session using this plugin; each Session sees and stops only its own. */
export class BackgroundCommands {
  readonly #owners = new Map<string, SessionHookHandle>();
  readonly #jobs = new Map<string, Job>();
  readonly #maxJobs: number;
  readonly #maxOutputBytes: number;
  /** One temporary output directory per Session, removed when it closes. */
  readonly #directories = new Map<string, Promise<string>>();
  #next = 0;

  constructor({
    maxBackgroundJobs = DEFAULT_MAX_BACKGROUND_JOBS,
    maxBackgroundOutputBytes = DEFAULT_MAX_BACKGROUND_OUTPUT_BYTES,
  }: BackgroundOptions = {}) {
    if (!Number.isSafeInteger(maxBackgroundJobs) || maxBackgroundJobs < 1)
      invalidConfiguration("maxBackgroundJobs must be a positive safe integer");
    if (!Number.isSafeInteger(maxBackgroundOutputBytes) || maxBackgroundOutputBytes < 1)
      invalidConfiguration("maxBackgroundOutputBytes must be a positive safe integer");
    this.#maxJobs = maxBackgroundJobs;
    this.#maxOutputBytes = maxBackgroundOutputBytes;
  }

  /** Tool contexts carry no Session, so `tool.before` records which Session made the call. */
  claim(toolExecutionId: string, session: SessionHookHandle | undefined): void {
    if (session) this.#owners.set(toolExecutionId, session);
  }

  #owner(toolExecutionId: string): SessionHookHandle {
    const session = this.#owners.get(toolExecutionId);
    this.#owners.delete(toolExecutionId);
    if (!session)
      throw new TessarWorkspaceError(BACKGROUND_UNAVAILABLE, "Background commands need a Session", { source: "tool" });
    return session;
  }

  async start(
    toolExecutionId: string,
    spawnChild: () => Child,
    stopChild: (child: Child) => Promise<void>,
  ): Promise<{ jobId: string; outputPath: string }> {
    const session = this.#owner(toolExecutionId);
    if ([...this.#jobs.values()].filter((job) => job.sessionId === session.id).length >= this.#maxJobs)
      throw new TessarWorkspaceError(TOO_MANY_BACKGROUND_COMMANDS,
        `A Session can run at most ${this.#maxJobs} background commands`, { source: "tool" });
    let directory = this.#directories.get(session.id);
    if (!directory) this.#directories.set(session.id, directory = mkdtemp(join(tmpdir(), OUTPUT_DIRECTORY_PREFIX)));
    const jobId = JOB_ID_PREFIX + ++this.#next;
    const outputPath = join(await directory, jobId + OUTPUT_EXTENSION);
    const file = createWriteStream(outputPath);
    const child = spawnChild();
    let written = 0;
    const write = (chunk: Buffer) => {
      if (written >= this.#maxOutputBytes) return;
      const part = chunk.subarray(0, this.#maxOutputBytes - written);
      written += part.length;
      file.write(part);
      if (written >= this.#maxOutputBytes) file.write(TRUNCATED_NOTE);
    };
    child.stdout.on("data", write);
    child.stderr.on("data", write);
    const exited = new Promise<void>((resolve) => {
      const finish = (exitCode: number | null) => {
        if (!this.#jobs.delete(jobId)) return;
        file.end(() => resolve());
        if (job.stopped || session.isDisposed()) return;
        session.followUp(`Background command ${jobId} exited with code ${exitCode}. Output: ${outputPath}`)
          .catch(() => {});
      };
      child.once("close", finish);
      child.once("error", () => finish(null));
    });
    const job: Job = {
      sessionId: session.id,
      stopped: false,
      stop: async () => {
        job.stopped = true;
        await stopChild(child).catch(() => {});
        await exited;
      },
    };
    this.#jobs.set(jobId, job);
    return { jobId, outputPath };
  }

  async stop(toolExecutionId: string, jobId: string): Promise<void> {
    const session = this.#owner(toolExecutionId);
    const job = this.#jobs.get(jobId);
    if (!job || job.sessionId !== session.id)
      throw new TessarWorkspaceError(UNKNOWN_BACKGROUND_COMMAND, `No running background command ${jobId}`, { source: "tool" });
    await job.stop();
  }

  /** Stops a closed Session's commands and removes their output files. */
  async close(sessionId: string): Promise<void> {
    // A call another hook denied never reaches its tool; drop its claim here.
    for (const [id, session] of this.#owners) if (session.id === sessionId) this.#owners.delete(id);
    await Promise.all([...this.#jobs.values()].filter((job) => job.sessionId === sessionId).map((job) => job.stop()));
    const directory = this.#directories.get(sessionId);
    this.#directories.delete(sessionId);
    if (directory) await rm(await directory, { recursive: true, force: true });
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.#directories.keys()].map((sessionId) => this.close(sessionId)));
  }
}

export function createStopCommand(commands: BackgroundCommands) {
  return createTool({
    name: STOP_COMMAND,
    description: "Stop a running background command and every process it started.",
    schema: z.object({
      jobId: z.string().min(1).describe("The jobId exec_command returned"),
    }),
    async execute({ jobId }, { toolExecutionId }) {
      await commands.stop(toolExecutionId, jobId);
      return { stopped: jobId };
    },
  });
}
