import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BeavoryCLIError, CLI_ERROR_CODE } from "../errors.js";
import { isLoopback, startPlaygroundServer, type PlaygroundServer, type PlaygroundServerOptions } from "./server.js";

/** `BROWSER=none`, as other dev tools read it. */
const NO_BROWSER = "none";
const PROTOCOLS: readonly string[] = ["http:", "https:"];
/** Where `beavory.listen()` serves by default. */
const DEFAULT_URL = "http://127.0.0.1:4117";
const DEFAULT_PORT = 4118;
const DEFAULT_HOST = "127.0.0.1";
const MAX_PORT = 65535;
const ANY_PORT = 0;
const AUTH_CHECK_PATH = "/api/agents";
const AUTH_CHECK_TIMEOUT_MS = 5_000;
const UNAUTHORIZED = 401;
const PORT_BUSY = "EADDRINUSE";
const USAGE = "Usage: beavory dev [--url <server>] [--port <port>] [--host <address>]";

export interface DevOptions {
  args: readonly string[];
  print(line: string): void;
  open?(url: string): void;
  /** The built page; the one inside this package by default. */
  assets?: string;
  signal?: AbortSignal;
}

/** Opens the playground on a running Beavory server; resolves once it is stopped. It never starts or imports a project. */
export async function runDev({ args, print, open = openBrowser, assets = fileURLToPath(new URL("../playground-page", import.meta.url)), signal }: DevOptions): Promise<void> {
  const { target, port, host } = readArguments(args);
  const local = isLoopback(host);
  if (!local) await requireAuth(target);
  // The server may be restarted without its sign-in later; one that is down is the proxy's to report.
  const server = await listen({ target, assets, port, host, guard: local ? undefined : () => authProblem(target) });
  print(`Beavory playground: ${server.url}\nServer: ${target.href.replace(/\/+$/, "")}\nPress Ctrl+C to stop.`);
  if (local && process.env.BROWSER !== NO_BROWSER) open(server.url);
  await stopped(signal);
  await server.close();
}

function readArguments(args: readonly string[]): { target: URL; port: number | undefined; host: string } {
  let values: { url?: string; port?: string; host?: string };
  try { values = parseArgs({ args: [...args], options: { url: { type: "string" }, port: { type: "string" }, host: { type: "string" } } }).values; }
  catch (cause) { throw invalid(`${(cause as Error).message}\n${USAGE}`, cause); }
  const { url = DEFAULT_URL, port, host = DEFAULT_HOST } = values;
  const target = URL.canParse(url) ? new URL(url) : undefined;
  if (!target || !PROTOCOLS.includes(target.protocol) || target.username || target.password || /[?#]/.test(url))
    throw invalid("--url must be an http(s) address without credentials, query or fragment");
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > MAX_PORT)) throw invalid(`--port must be a number from 0 to ${MAX_PORT}`);
  if (!host.trim()) throw invalid("--host must be an address");
  return { target, port: port === undefined ? undefined : Number(port), host };
}
function invalid(message: string, cause?: unknown): BeavoryCLIError {
  return new BeavoryCLIError(CLI_ERROR_CODE.INVALID_ARGUMENTS, message, { cause });
}

async function requireAuth(target: URL): Promise<void> {
  const problem = await authProblem(target, "A public --host needs the Beavory server running, to check that it asks for credentials");
  if (problem) throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_CONFIGURATION, problem);
}
/** Everyone who can reach a public address could use the agents, so the server itself must ask for credentials. */
async function authProblem(target: URL, whenDown?: string): Promise<string | undefined> {
  const address = target.href.replace(/\/+$/, "");
  const answer = await fetch(address + AUTH_CHECK_PATH, { redirect: "manual", signal: AbortSignal.timeout(AUTH_CHECK_TIMEOUT_MS) }).catch(() => undefined);
  await answer?.body?.cancel();
  if (!answer) return whenDown && `Cannot reach ${address}. ${whenDown}`;
  if (answer.status === UNAUTHORIZED) return;
  return answer.ok
    ? `${address} answers without credentials. Set server.auth on the Beavory server before using a public --host`
    : `${address} answers ${answer.status} instead of asking for credentials. Check --url and server.auth on the Beavory server`;
}

async function listen(options: Omit<PlaygroundServerOptions, "port"> & { port: number | undefined }): Promise<PlaygroundServer> {
  try { return await startPlaygroundServer({ ...options, port: options.port ?? DEFAULT_PORT }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== PORT_BUSY) throw error;
    if (options.port !== undefined) throw invalid(`Port ${options.port} is in use`, error);
    return startPlaygroundServer({ ...options, port: ANY_PORT });
  }
}

function stopped(signal: AbortSignal | undefined): Promise<void> {
  return new Promise(resolve => {
    const stop = () => {
      process.off("SIGINT", stop); process.off("SIGTERM", stop); signal?.removeEventListener("abort", stop);
      resolve();
    };
    process.on("SIGINT", stop); process.on("SIGTERM", stop); signal?.addEventListener("abort", stop);
    if (signal?.aborted) stop();
  });
}

/** Best effort: the address is printed too. */
function openBrowser(url: string): void {
  const [command, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] as const
    : process.platform === "darwin" ? ["open", [url]] as const : ["xdg-open", [url]] as const;
  spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => { }).unref();
}
