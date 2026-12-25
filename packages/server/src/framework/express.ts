import type { Express, Request as ExpressRequest, Response as ExpressResponse } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { BeavoryServerAdapter } from "./server-adapter.js";
import { BeavoryServerError } from "../errors.js";
import { HTTP_ERROR_CODE, HTTP_STATUS } from "../http/protocol.js";
import type { BeavoryRequestHandler } from "../types.js";

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);
const CONTENT_LENGTH = "content-length";
const CONTENT_ENCODING = "content-encoding";
// Only the pathname is read before dispatch, so any valid base works for the route check.
const PATH_BASE = "http://localhost";

async function dispatch(request: ExpressRequest, response: ExpressResponse, url: URL, handler: BeavoryRequestHandler): Promise<void> {
  const connection = new AbortController();
  response.once("close", () => { if (!response.writableFinished) connection.abort(); });
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
    else if (value !== undefined) headers.set(name, value);
  }
  let body: BodyInit | null = null;
  if (!BODYLESS_METHODS.has(request.method)) {
    // body-parser 1.x leaves {} on req.body for content types it skips; only a read stream holds a parsed body.
    if (request.body !== undefined && request.readableDidRead) {
      headers.delete(CONTENT_LENGTH);
      headers.delete(CONTENT_ENCODING);
      body = Buffer.isBuffer(request.body) ? new Uint8Array(request.body) : JSON.stringify(request.body);
    } else body = Readable.toWeb(request, {
      strategy: {
        highWaterMark: request.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength,
      }
    }) as unknown as ReadableStream<Uint8Array>;
  }
  const result = await handler(new Request(url, {
    method: request.method, headers, body, signal: connection.signal, duplex: "half",
  } as RequestInit));
  if (connection.signal.aborted) { await result.body?.cancel(); return; }
  response.statusCode = result.status;
  for (const [name, value] of result.headers) response.setHeader(name, value);
  if (result.body) await pipeline(Readable.fromWeb(result.body as unknown as NodeReadableStream), response).catch(error => {
    if (!connection.signal.aborted) throw error;
  });
  else response.end();
}

export class BeavoryServer extends BeavoryServerAdapter<Express> {
  protected registerHandler(handler: BeavoryRequestHandler): void {
    this.app.use((request, response, next) => {
      if (!this.accepts(new URL(request.url, PATH_BASE).pathname)) return next();
      let url: URL;
      try { url = new URL(request.url, `${request.protocol}://${request.get("host") ?? "localhost"}`); }
      catch {
        response.status(HTTP_STATUS.BAD_REQUEST).json({ error: new BeavoryServerError(HTTP_ERROR_CODE.INVALID_REQUEST, "Invalid Host header").toJSON() });
        return;
      }
      void dispatch(request, response, url, handler).catch(next);
    });
  }
}
