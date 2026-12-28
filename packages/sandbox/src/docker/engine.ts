import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { engineFailed } from "../errors.js";

const JSON_TYPE = "application/json";
const TAR_TYPE = "application/x-tar";
const FIRST_HTTP_ERROR = 400;
const NOT_FOUND = 404;
const DEFAULT_TAG = "latest";
const NAMED_PIPE = /^[\\/]{2}\.[\\/]pipe[\\/]/i;
const END_OF_INPUT = Buffer.alloc(0);
const END_FIRST_REPEAT_MS = 50;
const END_MAX_REPEAT_MS = 1_000;
// Every call is bounded, so a hung engine fails instead of blocking start(), spawn() or close().
const REQUEST_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_MS = 30_000;
/** How much of the output of a failed build its error quotes. */
const BUILD_OUTPUT_LENGTH = 1_000;
// A pull or build is one request.
const PULL_TIMEOUT_MS = 600_000;

export interface EngineReply {
  status: number;
  text: string;
}

/** A Docker Engine on another machine, reached over TLS with a client certificate. */
export interface RemoteEngine {
  host: string;
  port: number;
  ca: string | Buffer;
  cert: string | Buffer;
  key: string | Buffer;
}

/** A small Docker Engine API client over a Unix socket, a Windows named pipe or TLS; every failure is `SandboxEngineFailed`. */
export class Engine {
  /** Why writing to a connection failed, for those where it did. */
  readonly #broken = new WeakMap<Socket, Error>();

  /** Where the engine is, for messages. */
  readonly address: string;
  readonly #target: { socketPath: string } | RemoteEngine;

  constructor(target: string | RemoteEngine) {
    this.address = typeof target === "string" ? target : `${target.host}:${target.port}`;
    this.#target = typeof target === "string" ? { socketPath: target } : target;
  }

  #request(options: RequestOptions, reply?: (incoming: IncomingMessage) => void): ClientRequest {
    return ("host" in this.#target ? httpsRequest : httpRequest)({ ...this.#target, ...options }, reply);
  }

  /** Sends one request, with a tar archive or a value as JSON, and returns the reply whatever its status; rejects only when the engine does not answer in time. */
  send(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<EngineReply> {
    return new Promise((done, fail) => {
      const unreachable = (error: Error) => fail(this.#unreachable(method, path, error));
      const outgoing = this.#request({
        method, path, headers: { "Content-Type": Buffer.isBuffer(body) ? TAR_TYPE : JSON_TYPE }, signal: AbortSignal.timeout(timeoutMs),
      }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => done({ status: incoming.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        incoming.on("error", unreachable);
      });
      outgoing.on("error", unreachable);
      outgoing.end(body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  }

  /** Sends one request and parses its JSON reply; an HTTP error status rejects with Docker's message. */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const reply = await this.send(method, path, body);
    if (reply.status >= FIRST_HTTP_ERROR) throw this.#failed(method, path, reply);
    return reply.text ? this.#parse<T>(method, path, reply.text) : undefined as T;
  }

  /** Sends a DELETE that succeeds when the object is already gone. */
  async remove(path: string): Promise<void> {
    const reply = await this.send("DELETE", path);
    if (reply.status >= FIRST_HTTP_ERROR && reply.status !== NOT_FOUND) throw this.#failed("DELETE", path, reply);
  }

  /** Pulls `image` unless it is present. */
  async pull(image: string): Promise<void> {
    if ((await this.send("GET", `/images/${image}/json`)).status !== NOT_FOUND) return;
    // Without a tag, Docker would pull every tag of the repository.
    const tagged = image.includes("@") || image.slice(image.lastIndexOf("/") + 1).includes(":");
    const path = `/images/create?fromImage=${encodeURIComponent(image)}${tagged ? "" : `&tag=${DEFAULT_TAG}`}`;
    // shortcut: no registry credentials (X-Registry-Auth); pull private images before starting the sandbox.
    await this.#prepare(path, `Docker could not pull ${image}`);
  }

  /** Builds `image` from a tar archive with a Dockerfile, unless it is present. */
  async build(image: string, archive: Buffer): Promise<void> {
    if ((await this.send("GET", `/images/${image}/json`)).status !== NOT_FOUND) return;
    await this.#prepare(`/build?t=${encodeURIComponent(image)}&rm=1&forcerm=1`, `Docker could not build ${image}`, archive);
  }

  async #prepare(path: string, failure: string, body?: Buffer): Promise<void> {
    const reply = await this.send("POST", path, body, PULL_TIMEOUT_MS);
    // A failed pull or build can still answer 200, with the error in its progress stream.
    if (reply.status >= FIRST_HTTP_ERROR) throw engineFailed(`${failure}: ${this.#message(reply)}`);
    const events = reply.text.split("\n").filter((line) => line.trim()).map((line) => this.#parse<{ error?: string; stream?: string }>("POST", path, line));
    const error = events.find((event) => event.error)?.error;
    // The error of a build names only the command that failed; what the command printed says why.
    if (error !== undefined) throw engineFailed(`${failure}: ${error}\n${events.map((event) => event.stream ?? "").join("").slice(-BUILD_OUTPUT_LENGTH)}`.trimEnd());
  }

  /** Starts an exec, or attaches to a container, with an HTTP upgrade and returns the raw connection: stdin one way, the multiplexed output the other. */
  upgrade(path: string, body?: unknown): Promise<Socket> {
    return new Promise((done, fail) => {
      const outgoing = this.#request({ method: "POST", path, headers: { "Content-Type": JSON_TYPE, Connection: "Upgrade", Upgrade: "tcp" } });
      // Bounds only the wait for the upgrade; the connection then lives as long as the command.
      const timer = setTimeout(() => outgoing.destroy(new Error(`no answer within ${REQUEST_TIMEOUT_MS} ms`)), REQUEST_TIMEOUT_MS);
      outgoing.on("upgrade", (_incoming, socket, head) => {
        clearTimeout(timer);
        if (head.length) socket.unshift(head);
        // A machine that disappears closes nothing: without probes its commands would seem to run for ever.
        socket.setKeepAlive(true, KEEP_ALIVE_MS);
        this.#keepReading(socket);
        done(socket);
      });
      outgoing.on("response", (incoming) => {
        clearTimeout(timer);
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => fail(this.#failed("POST", path, { status: incoming.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") })));
      });
      outgoing.on("error", (error) => {
        clearTimeout(timer);
        fail(this.#unreachable("POST", path, error));
      });
      outgoing.end(JSON.stringify(body));
    });
  }

  /**
   * Node destroys a socket when a write fails, and with it output not read yet. Docker closes the connection when a
   * command ends, so input the command left unread would lose its output: keep write errors for `write()` instead.
   */
  #keepReading(socket: Socket): void {
    const settle = (done: (error?: Error | null) => void) => (error?: Error | null) => {
      if (error) this.#broken.set(socket, error);
      done();
    };
    const write = socket._write.bind(socket);
    const writev = socket._writev?.bind(socket);
    socket._write = (chunk, encoding, done) => write(chunk, encoding, settle(done));
    if (writev) socket._writev = (chunks, done) => writev(chunks, settle(done));
  }

  /** Writes to the stdin half of an upgraded connection; rejects when the command no longer takes input. */
  write(socket: Socket, chunk: Uint8Array): Promise<void> {
    return new Promise((done, fail) => socket.write(chunk, (error) => {
      const failure = error ?? this.#broken.get(socket);
      if (failure) fail(failure);
      else done();
    }));
  }

  /**
   * Ends the stdin half of an upgraded connection, keeping its output. A named pipe has no half-close: Docker reads a
   * zero-length message as the end of input, but can lose it while earlier input is still under way. After input, pass
   * `reading`, whether the command still runs: the message is then repeated until it does not.
   */
  async closeWrite(socket: Socket, reading?: () => Promise<boolean>): Promise<void> {
    if (!NAMED_PIPE.test(this.address)) return new Promise((done) => socket.end(done));
    const end = () => new Promise<void>((done) => socket.write(END_OF_INPUT, () => done()));
    await end();
    if (!reading) return;
    void (async () => {
      for (let delay = END_FIRST_REPEAT_MS; ; delay = Math.min(delay * 2, END_MAX_REPEAT_MS)) {
        await sleep(delay, undefined, { ref: false });
        // Writing to a command that ended would break the connection and lose output not read yet.
        if (socket.destroyed || !await reading()) return;
        await end();
      }
    })();
  }

  #parse<T>(method: string, path: string, text: string): T {
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw engineFailed(`Docker Engine ${method} ${path} answered with something other than JSON: ${text.slice(0, 200)}`, error);
    }
  }

  #unreachable(method: string, path: string, error: Error) {
    return engineFailed(`Docker Engine at ${this.address} did not answer ${method} ${path}: ${error.message}`, error);
  }

  #message(reply: EngineReply): string {
    try {
      return (JSON.parse(reply.text) as { message?: string }).message ?? reply.text;
    } catch {
      return reply.text;
    }
  }

  #failed(method: string, path: string, reply: EngineReply) {
    return engineFailed(`Docker Engine ${method} ${path} failed with ${reply.status}: ${this.#message(reply)}`, undefined, { status: reply.status });
  }
}
