import { once } from "node:events";
import { request, type Server } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startProxy } from "../src/proxy.js";

const LOOPBACK = "127.0.0.1";
const FORBIDDEN = 403;
let proxy: Server;
let port: number;

beforeEach(async () => {
  proxy = startProxy(["*.example.test", "[::1]"]).listen(0, LOOPBACK);
  await once(proxy, "listening");
  port = (proxy.address() as { port: number }).port;
});

afterEach(async () => {
  proxy.closeAllConnections();
  await new Promise<void>((done) => proxy.close(() => done()));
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
