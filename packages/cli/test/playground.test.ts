import { createServer, request, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDev } from "../src/playground/command.js";
import { isLoopback, startPlaygroundServer } from "../src/playground/server.js";

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function listen(handler: RequestListener, port = 0): Promise<{ server: Server; port: number; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
  const close = () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  cleanups.push(close);
  return { server, port: (server.address() as AddressInfo).port, close };
}
async function assets(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "beavory-playground-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "dist", "assets"), { recursive: true });
  await writeFile(join(root, "package.json"), "SECRET");
  await writeFile(join(root, "dist", "index.html"), "<title>Playground</title>");
  await writeFile(join(root, "dist", "assets", "app.js"), "export {};");
  return join(root, "dist");
}
async function playground(target: string, host = "127.0.0.1") {
  const server = await startPlaygroundServer({ target: new URL(target), assets: await assets(), port: 0, host });
  cleanups.push(() => server.close());
  return server;
}
interface Answer { status: number; headers: IncomingHttpHeaders; body: string }
/** `fetch` cannot send Host, Origin or an unnormalized path. */
function raw(url: string, path: string, headers: Record<string, string> = {}, method = "GET", body?: string): Promise<Answer> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname, port, path, headers, method }, response => {
      let text = "";
      response.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: text }));
    });
    outgoing.on("error", reject).end(body);
  });
}

describe("playground server", () => {
  it("proxies method, body, query and Authorization under the target's prefix", async () => {
    let seen: unknown;
    const upstream = await listen((incoming, response) => {
      let body = "";
      incoming.on("data", chunk => { body += chunk; }).on("end", () => {
        seen = { method: incoming.method, url: incoming.url, body, authorization: incoming.headers.authorization };
        response.writeHead(201, { "content-type": "application/json", "beavory-stream-id": "s1" }).end("[]");
      });
    });
    const { url } = await playground(`http://127.0.0.1:${upstream.port}/base`);
    const response = await fetch(url + "/api/agents?x=1", { method: "POST", body: "{}", headers: { authorization: "Bearer key", "content-type": "application/json" } });
    expect(response.status).toBe(201);
    expect(response.headers.get("beavory-stream-id")).toBe("s1");
    expect(await response.text()).toBe("[]");
    expect(seen).toEqual({ method: "POST", url: "/base/api/agents?x=1", body: "{}", authorization: "Bearer key" });
  });

  it("does not forward cookies either way", async () => {
    let cookie: string | undefined = "unset";
    const upstream = await listen((incoming, response) => { cookie = incoming.headers.cookie; response.setHeader("set-cookie", "a=b"); response.end("[]"); });
    const { url } = await playground(`http://127.0.0.1:${upstream.port}`);
    const answer = await raw(url, "/api/agents", { cookie: "session=1" });
    expect(answer.status).toBe(200);
    expect(cookie).toBeUndefined();
    expect(answer.headers["set-cookie"]).toBeUndefined();
  });

  it("passes SSE through before the response ends, and aborts the upstream request when the browser leaves", async () => {
    const left = Promise.withResolvers<void>();
    const upstream = await listen((_incoming, response) => {
      response.on("close", () => left.resolve());
      response.writeHead(200, { "content-type": "text/event-stream" }).write("data: 1\n\n");
    });
    const { url } = await playground(`http://127.0.0.1:${upstream.port}`);
    const control = new AbortController();
    const response = await fetch(url + "/api/stream", { signal: control.signal });
    const { value } = await response.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("data: 1\n\n");
    control.abort();
    await left.promise;
  });

  it("answers ServerUnreachable while the target is down and works once it is back", async () => {
    const first = await listen((_incoming, response) => { response.end("[]"); });
    const { url } = await playground(`http://127.0.0.1:${first.port}`);
    await first.close();
    const down = await fetch(url + "/api/agents");
    expect(down.status).toBe(502);
    expect(await down.json()).toEqual({
      error: { name: "BeavoryCLIError", code: "ServerUnreachable", message: `No Beavory server at http://127.0.0.1:${first.port}`, source: "beavory", retryable: true },
    });
    await listen((_incoming, response) => { response.end("[]"); }, first.port);
    expect((await fetch(url + "/api/agents")).status).toBe(200);
  });

  it("refuses a foreign Host on a loopback bind", async () => {
    let calls = 0;
    const upstream = await listen((_incoming, response) => { calls++; response.end("[]"); });
    const { url } = await playground(`http://127.0.0.1:${upstream.port}`);
    for (const path of ["/", "/api/agents"]) expect((await raw(url, path, { host: "evil.example" })).status).toBe(403);
    expect(calls).toBe(0);
    expect((await raw(url, "/api/agents", { host: "localhost:" + new URL(url).port })).status).toBe(200);
  });

  it("refuses a foreign Origin and explains a proxy that rewrites Host", async () => {
    let calls = 0;
    const upstream = await listen((_incoming, response) => { calls++; response.end("[]"); });
    const { url } = await playground(`http://127.0.0.1:${upstream.port}`);
    for (const origin of ["https://evil.example", "null"]) {
      const answer = await raw(url, "/api/agents", { origin }, "POST", "{}");
      expect(answer.status).toBe(403);
      expect(answer.body).toMatch(/Origin.*Host.*proxy/s);
    }
    expect(calls).toBe(0);
    expect((await raw(url, "/api/agents", { origin: url }, "POST", "{}")).status).toBe(200);
  });

  it("accepts any Host on a public bind when Origin matches it", async () => {
    const upstream = await listen((_incoming, response) => { response.end("[]"); });
    const { url } = await playground(`http://127.0.0.1:${upstream.port}`, "0.0.0.0");
    const local = url.replace("0.0.0.0", "127.0.0.1");
    expect((await raw(local, "/api/agents", { host: "play.example", origin: "https://play.example" })).status).toBe(200);
    expect((await raw(local, "/api/agents", { host: "play.example", origin: "https://evil.example" })).status).toBe(403);
  });

  it("serves the app for its own paths, with a content security policy", async () => {
    const { url } = await playground("http://127.0.0.1:1");
    for (const path of ["/", "/agents/a/chats/1"]) {
      const response = await fetch(url + path);
      expect(await response.text()).toContain("Playground");
      expect(response.headers.get("content-security-policy")).toContain("img-src 'self' data: blob:");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect((await fetch(url + "/assets/app.js")).headers.get("content-type")).toContain("text/javascript");
    expect((await fetch(url + "/missing.js")).status).toBe(404);
    expect((await fetch(url + "/", { method: "POST" })).status).toBe(405);
  });

  it("serves the app for an agent id with a dot", async () => {
    const { url } = await playground("http://127.0.0.1:1");
    expect(await (await fetch(url + "/agents/support.v2")).text()).toContain("Playground");
  });

  it("never serves a file outside the assets folder", async () => {
    const { url } = await playground("http://127.0.0.1:1");
    for (const path of ["/../package.json", "/..%2f..%2fpackage.json", "/..%2fpackage.json", "/%5c..%5cpackage.json", "/..%5cpackage.json", "/assets/..%2f..%2fpackage.json", "/%00", "/%"])
      expect((await raw(url, path)).body, path).not.toContain("SECRET");
  });

  it("knows loopback names", () => {
    for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"]) expect(isLoopback(host), host).toBe(true);
    for (const host of ["0.0.0.0", "::", "127.0.0.1.evil.example", "example.com", "192.168.1.2"]) expect(isLoopback(host), host).toBe(false);
  });
});

describe("beavory dev", () => {
  /** Starts the command and resolves with the address it prints. */
  async function dev(...args: string[]) {
    const control = new AbortController(), lines: string[] = [], opened: string[] = [];
    const printed = Promise.withResolvers<string>();
    const done = runDev({
      args, assets: await assets(), signal: control.signal, open: url => opened.push(url),
      print: line => { lines.push(line); const url = line.match(/http:\/\/\S+/)?.[0]; if (url) printed.resolve(url); },
    });
    const stop = async () => { control.abort(); await done.catch(() => { }); };
    cleanups.push(stop);
    const url = await Promise.race([printed.promise, done.then(() => { throw new Error("dev ended without an address"); })]);
    return { url, lines, opened, stop };
  }

  it("does not open a browser with BROWSER=none, as in other dev tools", async () => {
    const before = process.env.BROWSER;
    process.env.BROWSER = "none";
    try { expect((await dev("--port", "0")).opened).toEqual([]); }
    finally { if (before === undefined) delete process.env.BROWSER; else process.env.BROWSER = before; }
  });
  const open = () => listen((_incoming, response) => { response.end("[]"); });
  const guarded = () => listen((_incoming, response) => { response.writeHead(401).end(); });

  it("prints the address, opens the browser once and stops with its signal", async () => {
    const upstream = await open();
    const { url, opened, stop } = await dev("--url", `http://127.0.0.1:${upstream.port}`, "--port", "0");
    expect(opened).toEqual([url]);
    expect((await fetch(url + "/api/agents")).status).toBe(200);
    await stop();
    await expect(fetch(url)).rejects.toThrow();
  });

  it("starts while the Beavory server is not running yet", async () => {
    const { url } = await dev("--url", "http://127.0.0.1:1", "--port", "0");
    expect((await fetch(url)).status).toBe(200);
  });

  it("refuses arguments it cannot use", async () => {
    for (const args of [["--url", "ftp://a"], ["--url", "nope"], ["--url", "http://a/?x=1"], ["--url", "http://a/#x"], ["--url", "http://u:p@a"],
    ["--port", "70000"], ["--port", "x"], ["--port", ""], ["--host", ""], ["--nope"], ["extra"]])
      await expect(dev(...args), args.join(" ")).rejects.toMatchObject({ code: "InvalidArguments" });
  });

  it("refuses a public host unless the Beavory server asks for credentials", async () => {
    const upstream = await open();
    const refused = await dev("--host", "0.0.0.0", "--port", "0", "--url", `http://127.0.0.1:${upstream.port}`).catch(error => error);
    expect(refused).toMatchObject({ code: "InvalidConfiguration" });
    expect(refused.message).toContain("server.auth");
    await expect(dev("--host", "0.0.0.0", "--port", "0", "--url", "http://127.0.0.1:1")).rejects.toMatchObject({ code: "InvalidConfiguration" });
  });

  it("accepts a public host when the server answers 401, and opens no browser", async () => {
    const upstream = await guarded();
    const { opened, lines } = await dev("--host", "0.0.0.0", "--port", "0", "--url", `http://127.0.0.1:${upstream.port}`);
    expect(opened).toEqual([]);
    expect(lines.join("\n")).toContain("0.0.0.0");
  });

  it("takes another port when the default is busy, and fails when --port is busy", async () => {
    const busy = await listen(() => { }, 4118).catch(() => undefined);
    const { url } = await dev();
    expect(new URL(url).port).not.toBe("4118");
    const taken = await open();
    await expect(dev("--port", String(taken.port))).rejects.toMatchObject({ code: "InvalidArguments", message: expect.stringContaining(String(taken.port)) });
    await busy?.close();
  });
});
