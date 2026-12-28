import { once } from "node:events";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startProxy } from "../src/proxy.js";

const LOOPBACK = "127.0.0.1";
const FORBIDDEN = 403;
let proxy: Server;
let port: number;

const answers = vi.hoisted(() => new Map<string, string[]>());
vi.mock("node:dns", async (original) => {
  const dns = await original<typeof import("node:dns")>();
  return {
    ...dns,
    lookup: (host: string, options: object, done: (error: Error | null, found: { address: string; family: number }[]) => void) => {
      const found = answers.get(host);
      if (!found) return (dns.lookup as (...args: unknown[]) => void)(host, options, done);
      done(null, found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
    },
  };
});

async function open(allowed: readonly string[], denied?: readonly string[]): Promise<void> {
  proxy = startProxy(allowed, denied).listen(0, LOOPBACK);
  await once(proxy, "listening");
  port = (proxy.address() as { port: number }).port;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

beforeEach(() => open(["*.example.test", "[::1]"]));

afterEach(async () => {
  answers.clear();
  await close(proxy);
});

/** The proxy's status for a plain HTTP request to `url`, or the client error when it answers none. */
function through(url: string): Promise<number | string> {
  return new Promise((done) => {
    request({ host: LOOPBACK, port, path: url }, (reply) => {
      reply.resume();
      done(reply.statusCode ?? 0);
    }).on("error", (error: NodeJS.ErrnoException) => done(error.code ?? error.message)).end();
  });
}

it("lets a *. wildcard match subdomains only", async () => {
  expect(await through("http://example.test/")).toBe(FORBIDDEN);
  expect(await through("http://other.test/")).toBe(FORBIDDEN);
  // Allowed: the proxy tries the upstream, whose name does not resolve.
  expect(await through("http://a.example.test/")).not.toBe(FORBIDDEN);
});

it("matches an IPv6 entry in its bracketed form", async () => {
  // Allowed: nothing listens on port 1, so the upstream connection fails instead.
  expect(await through("http://[::1]:1/")).not.toBe(FORBIDDEN);
  expect(await through("http://[::2]:1/")).toBe(FORBIDDEN);
});

/** Reopens the proxy with other rules. */
async function reopen(allowed: readonly string[], denied?: readonly string[]): Promise<void> {
  await close(proxy);
  await open(allowed, denied);
}
/** The status line's code the proxy answers a CONNECT with; "" when it closes the connection instead. */
function tunnel(target: string): Promise<string> {
  return new Promise((done) => {
    let text = "";
    const socket = connect(port, LOOPBACK, () => socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
    socket.on("data", (data) => {
      text += data;
      socket.destroy();
    }).on("error", () => undefined).on("close", () => done(text.split(" ")[1] ?? ""));
  });
}
/** A server on the host machine that counts what reaches it. */
async function hostServer() {
  const requests: string[] = [];
  const server = createServer((incoming, outgoing) => {
    requests.push(incoming.headers.host ?? "");
    outgoing.end("host");
  }).listen(0, LOOPBACK);
  await once(server, "listening");
  return { requests, port: (server.address() as { port: number }).port, close: () => close(server) };
}

it("refuses a denied host although it is allowed, by name, wildcard and with a trailing dot", async () => {
  await reopen(["*", "*.example.test"], ["gist.example.test", "*.blocked.test", "example.org"]);
  for (const host of ["gist.example.test", "GIST.example.test", "gist.example.test.", "a.blocked.test", "a.blocked.test.", "example.org", "example.org.."]) {
    expect(await through(`http://${host}/`), host).toBe(FORBIDDEN);
    expect(await tunnel(`${host}:443`), host).toBe(String(FORBIDDEN));
  }
  for (const host of ["other.example.test", "blocked.test", "a.example.org"])
    expect(await through(`http://${host}:1/`), host).not.toBe(FORBIDDEN);
});

it("refuses a denied address however it is reached", async () => {
  await reopen(["*", "alias.test"], ["203.0.113.7", "[2001:db8::7]"]);
  answers.set("alias.test", ["203.0.113.7"]);
  answers.set("alias6.test", ["2001:db8::7"]);
  for (const host of ["203.0.113.7", "[2001:db8:0::7]", "[::ffff:203.0.113.7]", "alias.test", "alias6.test"])
    expect(await through(`http://${host}:1/`), host).toBe(FORBIDDEN);
});

it("opens only the public internet with *", async () => {
  await reopen(["*"]);
  const own = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []).map(({ address, family }) => family === "IPv6" ? `[${address}]` : address);
  for (const host of [
    "127.0.0.1", "127.1", "2130706433", "0.0.0.0", "10.0.0.1", "100.64.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "[::1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:10.0.0.1]", "[fd00:ec2::254]", "[fe80::1]", ...own,
  ]) {
    expect(await through(`http://${host}:1/`), host).toBe(FORBIDDEN);
    expect(await tunnel(`${host}:1`), host).toBe(String(FORBIDDEN));
  }
  // A public name that points inside is checked by the address it resolves to.
  answers.set("inside.test", ["10.0.0.1", "::1"]);
  expect(await through("http://inside.test:1/")).toBe(FORBIDDEN);
  expect(await tunnel("inside.test:1")).toBe(String(FORBIDDEN));
  expect(await through("http://localhost:1/")).toBe(FORBIDDEN);
});

it("reaches the host machine beside * only when it is listed", async () => {
  const host = await hostServer();
  try {
    await reopen(["*", "127.0.0.1"]);
    expect(await through(`http://127.0.0.1:${host.port}/`)).toBe(200);
    expect(await tunnel(`127.0.0.1:${host.port}`)).toBe("200");
    await reopen(["*"]);
    expect(await through(`http://127.0.0.1:${host.port}/`)).toBe(FORBIDDEN);
    expect(host.requests).toHaveLength(1);
  } finally {
    await host.close();
  }
});

it("does not reuse a connection the application opened", async () => {
  const host = await hostServer();
  try {
    await reopen(["*"]);
    const url = `http://localhost:${host.port}/`;
    // The application's own request leaves a pooled connection in Node's global agent.
    await new Promise<void>((done) => request(url, { family: 4 }, (reply) => reply.resume().on("end", () => done())).end());
    expect(await through(url)).toBe(FORBIDDEN);
    expect(host.requests).toHaveLength(1);
  } finally {
    await host.close();
  }
});

it("keeps the port and address a CONNECT names", async () => {
  const ports: number[] = [];
  const v6 = createServer().on("connection", (socket) => {
    ports.push(socket.localPort!);
    socket.destroy();
  }).listen(0, "::1");
  await once(v6, "listening");
  try {
    const target = (v6.address() as { port: number }).port;
    expect(await tunnel(`[::1]:${target}`)).toBe("200");
    await vi.waitFor(() => expect(ports).toEqual([target]));
  } finally {
    await close(v6);
  }
});
