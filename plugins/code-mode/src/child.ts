// Child bootstrap for StdioExecutor, passed with -e. It cannot read other files, so it imports only node: built-ins.
import { createInterface } from "node:readline";
import { format, types } from "node:util";
import vm from "node:vm";

// Duplicated from the host because this entry cannot import package files.
const SCRIPT_FILENAME = "codemode.js";
const CODEMODE = "codemode";
// Read by await and JSON.stringify, so a namespace without such a tool answers undefined instead of the help.
const PROTOCOL_KEYS = new Set(["then", "toJSON"]);
const MESSAGE = { hello: "hello", ready: "ready", start: "start", call: "call", result: "result", log: "log", done: "done" } as const;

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
  const line = /codemode\.js:(\d+)/.exec(String(error.stack))?.[1];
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

// A namespace global: own tools only, so a misspelled or prototype name (toString) gets help instead of a call.
function namespace(name: string, tools: Record<string, (input: unknown) => Promise<unknown>>): object {
  return new Proxy(tools, {
    get(target, key) {
      if (typeof key !== "string") return undefined;
      if (Object.hasOwn(target, key)) return target[key];
      if (PROTOCOL_KEYS.has(key)) return undefined;
      const help = name === CODEMODE
        ? `${CODEMODE} has only search(query) and describe(target).`
        : `Use ${CODEMODE}.search("...") or ${CODEMODE}.describe("${name}").`;
      return () => {
        throw new TypeError(`${name}.${key} is not a function. ${help}`);
      };
    },
  });
}

// Sent as written, for progress, and kept for the result.
function capture(...args: unknown[]): void {
  const text = format(...args);
  logs.push(text);
  send({ type: MESSAGE.log, text });
}

async function start(code: string, paths: string[]): Promise<void> {
  try {
    // A path splits at its first dot into the namespace and the tool name.
    const namespaces = new Map<string, Record<string, (input: unknown) => Promise<unknown>>>();
    for (const path of paths) {
      const dot = path.indexOf(".");
      const tools = namespaces.get(path.slice(0, dot)) ?? Object.create(null);
      tools[path.slice(dot + 1)] = (input: unknown) => call(path, input);
      namespaces.set(path.slice(0, dot), tools);
    }
    const globals = Object.fromEntries([...namespaces].map(([name, tools]) => [name, namespace(name, tools)]));
    const console = { log: capture, info: capture, warn: capture, error: capture, debug: capture };
    const context = vm.createContext({ ...globals, console }, { codeGeneration: { strings: false, wasm: false } });
    const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: SCRIPT_FILENAME });
    const value = await script.runInContext(context);
    send({ type: MESSAGE.done, result: toJson(value), logs });
  } catch (error) {
    send({ type: MESSAGE.done, error: errorInfo(error), logs });
  }
}

// A rejection the script leaves unhandled must not crash the child before it reports.
process.on("unhandledRejection", () => { });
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
