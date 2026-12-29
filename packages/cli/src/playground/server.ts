import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { CLI_ERROR_CODE } from "../errors.js";

const API_PATH = "/api";
const OPENAPI_PATH = "/openapi.json";
/** The app's own addresses, whose agent and chat ids may contain a dot. */
const APP_PATH = "/agents/";
const INDEX_FILE = "index.html";
const HTTPS = "https:";
const HTTP_STATUS = { FORBIDDEN: 403, NOT_FOUND: 404, METHOD_NOT_ALLOWED: 405, BAD_GATEWAY: 502 } as const;
/** Cookies are left out: the page signs in with a token, and another site's page could make the browser send a cookie. */
const FORWARDED_HEADERS = ["accept", "authorization", "content-type", "content-length"] as const;
/** Of one connection, not of the answer, or cookies. */
const DROPPED_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "set-cookie"]);
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i;
const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json",
};
const DEFAULT_MIME = "application/octet-stream";
const PAGE_HEADERS = {
  // A model's answer is untrusted: no script or remote image it writes can load.
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

export interface PlaygroundServerOptions {
  /** The Beavory server; its path is the server's `prefix`. */
  target: URL;
  /** The folder of the built page. */
  assets: string;
  port: number;
  host: string;
}
export interface PlaygroundServer { url: string; close(): Promise<void> }

export function isLoopback(host: string): boolean { return LOOPBACK.test(host); }

/** Serves the page and passes API calls on to one Beavory server, so that server needs no CORS setup. */
export async function startPlaygroundServer({ target, assets, port, host }: PlaygroundServerOptions): Promise<PlaygroundServer> {
  const local = isLoopback(host);
  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      if (response.headersSent) response.destroy();
      else { console.error(error); response.writeHead(500).end(); }
    });
  });
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const refusal = refuse(request, local);
    if (refusal) return text(response, HTTP_STATUS.FORBIDDEN, refusal);
    const path = request.url!.split("?", 1)[0]!;
    if (path === API_PATH || path.startsWith(API_PATH + "/") || path === OPENAPI_PATH) return proxy(request, response, target);
    if (request.method !== "GET" && request.method !== "HEAD") return text(response, HTTP_STATUS.METHOD_NOT_ALLOWED, "Method not allowed");
    return page(path, response, assets);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  const name = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    url: `http://${name}:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}

/** Another website open in the same browser must not drive a local agent, by its own requests or by a name it points here. */
function refuse(request: IncomingMessage, local: boolean): string | undefined {
  const host = request.headers.host ?? "", { origin } = request.headers;
  if (local && !isLoopback(host.replace(/:\d+$/, ""))) return "The playground answers only on this machine";
  if (origin !== undefined && hostOf(origin) !== host.toLowerCase())
    return "Origin does not match Host. A reverse proxy in front of the playground must pass the Host header on unchanged";
}
function hostOf(origin: string): string | undefined {
  return URL.canParse(origin) ? new URL(origin).host || undefined : undefined;
}

async function proxy(request: IncomingMessage, response: ServerResponse, target: URL): Promise<void> {
  const headers: OutgoingHttpHeaders = {};
  for (const name of FORWARDED_HEADERS) if (request.headers[name] !== undefined) headers[name] = request.headers[name];
  const send = target.protocol === HTTPS ? httpsRequest : httpRequest;
  const upstream = send({
    protocol: target.protocol, hostname: target.hostname.replace(/^\[|\]$/g, ""), port: target.port,
    method: request.method, path: target.pathname.replace(/\/+$/, "") + request.url, headers,
  });
  response.once("close", () => upstream.destroy());
  const answer = new Promise<IncomingMessage>((resolve, reject) => { upstream.once("response", resolve); upstream.on("error", reject); });
  // A server may answer before it has read the whole body.
  pipeline(request, upstream).catch(() => { });
  let incoming: IncomingMessage;
  try { incoming = await answer; }
  catch {
    if (response.destroyed) return;
    const base = target.href.replace(/\/+$/, "");
    response.writeHead(HTTP_STATUS.BAD_GATEWAY, { "content-type": MIME[".json"] }).end(JSON.stringify({
      error: { name: "BeavoryCLIError", code: CLI_ERROR_CODE.SERVER_UNREACHABLE, message: "No Beavory server at " + base, source: "beavory", retryable: true },
    }));
    return;
  }
  const answered = Object.entries(incoming.headers).filter(([name]) => !DROPPED_HEADERS.has(name));
  response.writeHead(incoming.statusCode!, Object.fromEntries(answered) as OutgoingHttpHeaders);
  response.flushHeaders();
  // Either side may leave in the middle of a stream; the other side is closed with it.
  await pipeline(incoming, response).catch(() => { });
}

async function page(path: string, response: ServerResponse, assets: string): Promise<void> {
  const file = await assetFile(path, assets);
  const isApp = path.startsWith(APP_PATH) || !extname(path);
  if (!file && !isApp) return text(response, HTTP_STATUS.NOT_FOUND, "Not found");
  const served = file ?? join(assets, INDEX_FILE);
  response.writeHead(200, { ...PAGE_HEADERS, "content-type": MIME[extname(served)] ?? DEFAULT_MIME, "cache-control": "no-cache" });
  await pipeline(createReadStream(served), response);
}
async function assetFile(path: string, assets: string): Promise<string | undefined> {
  let file: string;
  try { file = join(assets, decodeURIComponent(path)); } catch { return; }
  const inside = relative(assets, file);
  if (!inside || inside.startsWith("..") || isAbsolute(inside) || inside.includes("\0")) return;
  return await stat(file).then(entry => entry.isFile(), () => false) ? file : undefined;
}
function text(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(message);
}
