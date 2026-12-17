import { fork } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@tessar/core";
import { TessarCodeModeError } from "./errors.js";
import type { CodeExecutor, CodeFunctions, ExecuteResult } from "./executor.js";

const CHILD_HEAP_MIB = 128;
const CODE_EXECUTOR_EXITED = "CodeExecutorExited";
const CODE_EXECUTOR_INVALID_MESSAGE = "CodeExecutorInvalidMessage";
// Tests run child.ts from source; builds run child.js.
const CHILD_ENTRY = new URL(`./child${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
// IPC message types, duplicated in child.ts because the child cannot import package files.
const MESSAGE = { start: "start", call: "call", result: "result", done: "done" } as const;

type ChildMessage =
  | { type: typeof MESSAGE.call; id: number; name: string; input: JsonValue }
  | ({ type: typeof MESSAGE.done } & ExecuteResult);

// A script that escapes the vm can send anything, so the host checks each message's shape.
function isChildMessage(message: unknown): message is ChildMessage {
  if (typeof message !== "object" || message === null) return false;
  const m = message as Record<string, unknown>;
  if (m.type === MESSAGE.call) return Number.isInteger(m.id) && typeof m.name === "string" && "input" in m;
  if (m.type !== MESSAGE.done || !Array.isArray(m.logs) || !m.logs.every((log) => typeof log === "string")) return false;
  if ("result" in m) return !("error" in m);
  const error = m.error as Record<string, unknown> | null | undefined;
  return typeof error === "object" && error !== null && typeof error.name === "string" && typeof error.message === "string"
    && (error.line === undefined || typeof error.line === "number");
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

/** Runs each script in a new Node child under `--permission`: no file access, no child processes. Network stays allowed. */
export class NodeProcessExecutor implements CodeExecutor {
  execute(code: string, fns: CodeFunctions, signal: AbortSignal): Promise<ExecuteResult> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      let finished = false;
      const child = fork(CHILD_ENTRY, [], {
        execArgv: ["--permission", "--disallow-code-generation-from-strings", `--max-old-space-size=${CHILD_HEAP_MIB}`],
        env: {},
        serialization: "json",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const finish = (settle: () => void) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", onAbort);
        // The error listener stays so a failed kill cannot become an unhandled error.
        child.removeAllListeners("message").removeAllListeners("exit");
        child.kill();
        settle();
      };
      const onAbort = () => finish(() => reject(signal.reason));
      const reply = (message: object) => {
        if (!finished && child.connected) child.send(message);
      };
      const call = async (id: number, name: string, input: JsonValue) => {
        try {
          const fn = Object.hasOwn(fns, name) ? fns[name] : undefined;
          if (!fn) throw new TypeError(`codemode.${name} is not a function`);
          // Sending inside the try turns a value IPC cannot serialize (BigInt, circular) into a rejected call.
          reply({ type: MESSAGE.result, id, value: await fn(input) });
        } catch (error) {
          reply({ type: MESSAGE.result, id, error: errorInfo(error) });
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("message", (message: unknown) => {
        if (!isChildMessage(message)) {
          finish(() => reject(new TessarCodeModeError(CODE_EXECUTOR_INVALID_MESSAGE, "The code executor sent a malformed message.")));
          return;
        }
        if (message.type === MESSAGE.call) {
          // A call that still fails (a throwing toStringTag, say) ends the run rather than the host process.
          call(message.id, message.name, message.input).catch((error: unknown) => finish(() => reject(error)));
          return;
        }
        const { type: _, ...result } = message;
        finish(() => resolve(result));
      });
      child.on("exit", (exitCode, exitSignal) => finish(() => reject(new TessarCodeModeError(
        CODE_EXECUTOR_EXITED,
        `The code executor exited unexpectedly with ${exitSignal === null ? `code ${exitCode}` : `signal ${exitSignal}`}.`,
      ))));
      child.on("error", (error) => finish(() => reject(error)));
      child.send({ type: MESSAGE.start, code, names: Object.keys(fns) });
    });
  }
}
