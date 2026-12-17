import { request } from "node:http";
import type { Socket } from "node:net";
import { sandboxUnavailable } from "../errors.js";

const JSON_TYPE = "application/json";
const FIRST_HTTP_ERROR = 400;
const NOT_FOUND = 404;
const DEFAULT_TAG = "latest";
const NAMED_PIPE = /^[\\/]{2}\.[\\/]pipe[\\/]/i;
const END_OF_INPUT = Buffer.alloc(0);

export interface EngineReply {
  status: number;
  text: string;
}

/** A small Docker Engine API client over a Unix socket or a Windows named pipe; every failure is `SandboxUnavailable`. */
export class Engine {
  constructor(readonly socketPath: string) { }

  /** Sends one request and returns the reply whatever its status; rejects only when the engine cannot be reached in time. */
  send(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<EngineReply> {
    return new Promise((done, fail) => {
      const unreachable = (error: Error) => fail(this.#unreachable(method, path, error));
      const outgoing = request({
        socketPath: this.socketPath, method, path, headers: { "Content-Type": JSON_TYPE },
        ...(timeoutMs === undefined ? {} : { signal: AbortSignal.timeout(timeoutMs) }),
      }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => done({ status: incoming.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        incoming.on("error", unreachable);
      });
      outgoing.on("error", unreachable);
      outgoing.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  /** Sends one request and parses its JSON reply; an HTTP error status rejects with Docker's message. */
  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const reply = await this.send(method, path, body);
    if (reply.status >= FIRST_HTTP_ERROR) throw this.#failed(method, path, reply);
    return (reply.text ? JSON.parse(reply.text) : undefined) as T;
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
    const query = `fromImage=${encodeURIComponent(image)}${tagged ? "" : `&tag=${DEFAULT_TAG}`}`;
    // shortcut: no registry credentials (X-Registry-Auth); pull private images before starting the sandbox.
    const reply = await this.send("POST", `/images/create?${query}`);
    // A failed pull can still answer 200, with the error in its progress stream.
    const error = reply.status >= FIRST_HTTP_ERROR ? this.#message(reply)
      : reply.text.split("\n").map((line) => line.trim() ? JSON.parse(line) as { error?: string } : {}).find((event) => event.error)?.error;
    if (error !== undefined) throw sandboxUnavailable(`Docker could not pull ${image}: ${error}`);
  }

  /** Starts an exec with an HTTP upgrade and returns the raw connection: stdin one way, the multiplexed output the other. */
  upgrade(path: string, body: unknown): Promise<Socket> {
    return new Promise((done, fail) => {
      const outgoing = request({ socketPath: this.socketPath, method: "POST", path, headers: { "Content-Type": JSON_TYPE, Connection: "Upgrade", Upgrade: "tcp" } });
      outgoing.on("upgrade", (_incoming, socket, head) => {
        if (head.length) socket.unshift(head);
        done(socket);
      });
      outgoing.on("response", (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => fail(this.#failed("POST", path, { status: incoming.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") })));
      });
      outgoing.on("error", (error) => fail(this.#unreachable("POST", path, error)));
      outgoing.end(JSON.stringify(body));
    });
  }

  /** Ends the stdin half of an upgraded connection, keeping its output. A named pipe has no half-close: Docker reads a zero-length message as the end of input. */
  closeWrite(socket: Socket): Promise<void> {
    return new Promise((done) => NAMED_PIPE.test(this.socketPath) ? socket.write(END_OF_INPUT, () => done()) : socket.end(done));
  }

  #unreachable(method: string, path: string, error: Error) {
    return sandboxUnavailable(`Docker Engine at ${this.socketPath} did not answer ${method} ${path}: ${error.message}`, error);
  }

  #message(reply: EngineReply): string {
    try {
      return (JSON.parse(reply.text) as { message?: string }).message ?? reply.text;
    } catch {
      return reply.text;
    }
  }

  #failed(method: string, path: string, reply: EngineReply) {
    return sandboxUnavailable(`Docker Engine ${method} ${path} failed with ${reply.status}: ${this.#message(reply)}`);
  }
}
