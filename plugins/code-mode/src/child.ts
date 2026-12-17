// Child bootstrap for StdioExecutor, passed with -e. It cannot read other files, so it imports only node: built-ins.
import { createInterface } from "node:readline";
import { format, types } from "node:util";
import vm from "node:vm";

// Duplicated from the host because this entry cannot import package files.
const SCRIPT_FILENAME = "run_code.js";
const MESSAGE = { hello: "hello", ready: "ready", start: "start", call: "call", result: "result", done: "done" } as const;

type ErrorInfo = { name: string; message: string; line?: number };
type HostMessage =
  | { type: typeof MESSAGE.hello }
  | { type: typeof MESSAGE.start; code: string; names: string[] }
  | { type: typeof MESSAGE.result; id: number; value?: unknown; error?: ErrorInfo };

const logs: string[] = [];
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
let nextId = 0;

// One JSON object per line; JSON.stringify escapes newlines, and stdout carries nothing else.
function send(message: object): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null));
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function errorInfo(error: unknown): ErrorInfo {
  if (!types.isNativeError(error)) return { name: "Error", message: describe(error) };
  const line = /run_code\.js:(\d+)/.exec(String(error.stack))?.[1];
  return {
    name: String(error.name),
    message: String(error.message),
    ...(line === undefined ? {} : { line: Number(line) - 1 }),
  };
}

function call(name: string, input: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    // A call without an argument sends {}, so tools that take no input accept it.
    send({ type: MESSAGE.call, id, name, input: input === undefined ? {} : toJson(input) });
    pending.set(id, { resolve, reject });
  });
}

function capture(...args: unknown[]): void {
  logs.push(format(...args));
}

async function start(code: string, names: string[]): Promise<void> {
  try {
    const codemode = Object.fromEntries(names.map((name) => [name, (input: unknown) => call(name, input)]));
    const console = { log: capture, info: capture, warn: capture, error: capture, debug: capture };
    const context = vm.createContext({ codemode, console }, { codeGeneration: { strings: false, wasm: false } });
    const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: SCRIPT_FILENAME });
    const value = await script.runInContext(context);
    send({ type: MESSAGE.done, result: toJson(value), logs });
  } catch (error) {
    send({ type: MESSAGE.done, error: errorInfo(error), logs });
  }
}

// A rejection the script leaves unhandled must not crash the child before it reports.
process.on("unhandledRejection", () => {});
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  const message = JSON.parse(line) as HostMessage;
  if (message.type === MESSAGE.hello) {
    send({ type: MESSAGE.ready });
    return;
  }
  if (message.type === MESSAGE.start) {
    void start(message.code, message.names);
    return;
  }
  const waiter = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) waiter?.reject(Object.assign(new Error(message.error.message), { name: message.error.name }));
  else waiter?.resolve(message.value);
});
