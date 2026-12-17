import { fork } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@tessar/core";
import { TessarCodeModeError } from "./errors.js";
import type { CodeExecutor, CodeFunctions, ExecuteResult } from "./executor.js";

const CHILD_HEAP_MIB = 128;
const CODE_EXECUTOR_EXITED = "CodeExecutorExited";
// Tests run child.ts from source; builds run child.js.
const CHILD_ENTRY = new URL(`./child${extname(fileURLToPath(import.meta.url))}`, import.meta.url);

type ChildMessage =
  | { type: "call"; id: number; name: string; input: JsonValue }
  | ({ type: "done" } & ExecuteResult);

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
          reply({ type: "result", id, value: await fn(input) });
        } catch (error) {
          reply(error instanceof Error
            ? { type: "result", id, error: { name: String(error.name), message: String(error.message) } }
            : { type: "result", id, error: { name: "Error", message: String(error) } });
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("message", (message: ChildMessage) => {
        if (message.type === "call") {
          void call(message.id, message.name, message.input);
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
      child.send({ type: "start", code, names: Object.keys(fns) });
    });
  }
}
