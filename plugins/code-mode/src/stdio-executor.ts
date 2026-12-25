import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@beavory/core";
import type { SandboxProcess } from "@beavory/sandbox";
import { INVALID_CONFIGURATION, BeavoryCodeModeError } from "./errors.js";
import type { CodeExecutor, CodeFunctions, ExecuteResult } from "./executor.js";

const CHILD_HEAP_MIB = 128;
// The bootstrap is passed with -e, so nothing is written into the sandbox; it uses import, so it runs as a module.
const NODE_FLAGS = [
  "--permission",
  "--disallow-code-generation-from-strings",
  `--max-old-space-size=${CHILD_HEAP_MIB}`,
  "--input-type=module",
  "-e",
];
const COMMAND_NOT_FOUND = 127;
// How long the child has to answer hello; generous for a cold `docker exec`. The run's own timeout still applies.
const STARTUP_TIMEOUT_MS = 30_000;
// Well above the value cap plus logs, which the host trims only after it receives them.
const MAX_LINE_LENGTH = 64 * 1024 * 1024;
const CODE_EXECUTOR_EXITED = "CodeExecutorExited";
const CODE_EXECUTOR_INVALID_MESSAGE = "CodeExecutorInvalidMessage";
const TYPESCRIPT_EXTENSION = ".ts";
const LINE_END = "\n";
// Tests run child.ts from source; builds run child.js.
const CHILD_ENTRY = new URL(`./child${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
// Message types, duplicated in child.ts because the child cannot import package files.
const MESSAGE = { hello: "hello", ready: "ready", start: "start", call: "call", result: "result", log: "log", done: "done" } as const;

type ChildMessage =
  | { type: typeof MESSAGE.ready }
  | { type: typeof MESSAGE.log; text: string }
  | { type: typeof MESSAGE.call; id: number; name: string; input: JsonValue }
  | ({ type: typeof MESSAGE.done } & ExecuteResult);

let bootstrap: string | undefined;

function childSource(): string {
  if (bootstrap === undefined) {
    const source = readFileSync(CHILD_ENTRY, "utf8");
    bootstrap = CHILD_ENTRY.pathname.endsWith(TYPESCRIPT_EXTENSION) ? stripTypeScriptTypes(source) : source;
  }
  return bootstrap;
}

// A script that escapes the vm can write anything, so the host checks each message's shape.
function isChildMessage(message: unknown): message is ChildMessage {
  if (typeof message !== "object" || message === null) return false;
  const m = message as Record<string, unknown>;
  if (m.type === MESSAGE.ready) return true;
  if (m.type === MESSAGE.call) return Number.isInteger(m.id) && typeof m.name === "string" && "input" in m;
  if (m.type === MESSAGE.log) return typeof m.text === "string";
  if (m.type !== MESSAGE.done || !Array.isArray(m.logs) || !m.logs.every((log) => typeof log === "string")) return false;
  if ("result" in m) return !("error" in m);
  const error = m.error as Record<string, unknown> | null | undefined;
  return typeof error === "object" && error !== null && typeof error.name === "string" && typeof error.message === "string"
    && (error.line === undefined || typeof error.line === "number");
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function errorInfo(error: unknown): { name: string; message: string } {
  try {
    if (error instanceof Error) return { name: String(error.name), message: String(error.message) };
    return { name: "Error", message: String(error) };
  } catch {
    // String() throws for values such as Object.create(null).
    return { name: "Error", message: Object.prototype.toString.call(error) };
  }
}

function exitedError(exitCode: number | null, signal: string | null): BeavoryCodeModeError {
  if (exitCode === COMMAND_NOT_FOUND)
    return new BeavoryCodeModeError(INVALID_CONFIGURATION, "The sandbox could not run node: Code Mode needs node on the sandbox's PATH.");
  return new BeavoryCodeModeError(
    CODE_EXECUTOR_EXITED,
    `The code executor exited unexpectedly with ${signal === null ? `code ${exitCode}` : `signal ${signal}`}.`,
  );
}

/**
 * Runs each script in a new `node` under `--permission` (no file access, no child processes; network stays allowed),
 * exchanging one JSON message per line over its stdin and stdout.
 */
export class StdioExecutor implements CodeExecutor {
  readonly #launch: (args: string[]) => Promise<SandboxProcess>;
  readonly #startupTimeoutMs: number;
  readonly #maxLineLength: number;

  /** `limits` exist for tests. */
  constructor(
    launch: (args: string[]) => Promise<SandboxProcess>,
    { startupTimeoutMs = STARTUP_TIMEOUT_MS, maxLineLength = MAX_LINE_LENGTH }: { startupTimeoutMs?: number; maxLineLength?: number } = {},
  ) {
    this.#launch = launch;
    this.#startupTimeoutMs = startupTimeoutMs;
    this.#maxLineLength = maxLineLength;
  }

  async execute(code: string, fns: CodeFunctions, signal: AbortSignal, log?: (text: string) => void): Promise<ExecuteResult> {
    signal.throwIfAborted();
    const launched = this.#launch([...NODE_FLAGS, childSource()]);
    // An abort does not wait for a slow start (an image pull, say); a process that arrives later is killed.
    const child = await new Promise<SandboxProcess>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason);
        launched.then((late) => late.kill(), () => { }).catch(() => { });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      launched.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
    return new Promise((resolve, reject) => {
      let finished = false;
      const encoder = new TextEncoder();
      const writer = child.stdin.getWriter();
      const reader = child.stdout.getReader();
      const drain = new AbortController();
      let writing = Promise.resolve();
      let ready = false;
      const fail = (code: string, message: string) => finish(() => reject(new BeavoryCodeModeError(code, message)));
      // Hello and ready prove both directions work before the script is sent.
      const startup = setTimeout(
        () => fail(INVALID_CONFIGURATION, `The sandbox process did not answer within ${this.#startupTimeoutMs} ms: Code Mode needs two-way stdio.`),
        this.#startupTimeoutMs,
      );
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        clearTimeout(startup);
        signal.removeEventListener("abort", onAbort);
        reader.cancel().catch(() => { });
        writer.abort().catch(() => { });
        drain.abort();
        child.kill().catch(() => { });
        settle();
      };
      const onAbort = () => finish(() => reject(signal.reason));
      // Stringifies now, so a value JSON cannot encode (BigInt, circular) throws to the caller; one write at a time.
      const send = (message: object) => {
        const bytes = encoder.encode(`${JSON.stringify(message)}${LINE_END}`);
        writing = writing.then(() => finished ? undefined : writer.write(bytes)).catch(() => { });
      };
      const call = async (id: number, name: string, input: JsonValue) => {
        try {
          const fn = Object.hasOwn(fns, name) ? fns[name] : undefined;
          if (!fn) throw new TypeError(`${name} is not a function`);
          send({ type: MESSAGE.result, id, value: await fn(input) });
        } catch (error) {
          send({ type: MESSAGE.result, id, error: errorInfo(error) });
        }
      };
      const receive = (line: string) => {
        const message = line.length > this.#maxLineLength ? undefined : parse(line);
        if (!isChildMessage(message)) {
          fail(CODE_EXECUTOR_INVALID_MESSAGE, "The code executor sent a malformed message.");
          return;
        }
        if (message.type === MESSAGE.ready) {
          if (ready) return;
          ready = true;
          clearTimeout(startup);
          send({ type: MESSAGE.start, code, names: Object.keys(fns) });
          return;
        }
        if (message.type === MESSAGE.log) {
          log?.(message.text);
          return;
        }
        if (message.type === MESSAGE.call) {
          // A call that still fails (a throwing toStringTag, say) ends the run rather than the host process.
          call(message.id, message.name, message.input).catch((error: unknown) => finish(() => reject(error)));
          return;
        }
        const { type: _, ...result } = message;
        finish(() => resolve(result));
      };
      // Splits stdout into lines; a streaming decoder keeps a character split across chunks whole.
      const read = async () => {
        const decoder = new TextDecoder();
        let parts: string[] = [];
        let length = 0;
        while (!finished) {
          const { value, done } = await reader.read();
          if (done) return;
          let text = decoder.decode(value, { stream: true });
          for (let end = text.indexOf(LINE_END); end !== -1 && !finished; end = text.indexOf(LINE_END)) {
            parts.push(text.slice(0, end));
            receive(parts.join(""));
            parts = [];
            length = 0;
            text = text.slice(end + 1);
          }
          if (text === "" || finished) continue;
          parts.push(text);
          length += text.length;
          if (length > this.#maxLineLength) fail(CODE_EXECUTOR_INVALID_MESSAGE, "The code executor sent a malformed message.");
        }
      };

      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      // The child writes only warnings to stderr; it is read so a full pipe cannot block the child.
      child.stderr.pipeTo(new WritableStream(), { signal: drain.signal }).catch(() => { });
      read().catch((error: unknown) => finish(() => reject(error)));
      child.exited.then(
        ({ exitCode, signal: exitSignal }) => finish(() => reject(exitedError(exitCode, exitSignal))),
        (error: unknown) => finish(() => reject(error)),
      );
      send({ type: MESSAGE.hello });
    });
  }
}
