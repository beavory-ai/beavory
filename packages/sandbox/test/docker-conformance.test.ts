import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox, type SandboxProcess } from "../src/index.js";
import { sandboxConformance } from "../src/testing/index.js";

const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const PING_TIMEOUT_MS = 2_000;
const CASE_TIMEOUT_MS = 120_000;
const LABEL = "tessar.sandbox";
const PROBE_TIMEOUT_MS = 3_000;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;

/** Sends one Engine API request and parses the JSON reply. */
function engine<T>(path: string, timeoutMs?: number): Promise<{ status: number; text: string; json: () => T }> {
  return new Promise((done, fail) => {
    const outgoing = request({ socketPath: SOCKET, path, ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}) }, (incoming) => {
      let text = "";
      incoming.setEncoding("utf8").on("data", (chunk: string) => text += chunk).on("end", () =>
        done({ status: incoming.statusCode ?? 0, text, json: () => JSON.parse(text) as T }));
    });
    outgoing.on("error", fail).end();
  });
}

const REACHABLE = await engine("/_ping", PING_TIMEOUT_MS).then((reply) => reply.text === "OK", () => false);

describe.runIf(REACHABLE)("DockerSandbox conformance", () => {
  sandboxConformance("DockerSandbox", ({ root, denyRead }) => new DockerSandbox({ root, denyRead }));
});

describe.runIf(REACHABLE)("DockerSandbox with Docker", () => {
  let directory: string;
  let sandbox: DockerSandbox | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(homedir(), ".tessar-docker-test-"));
  });

  afterEach(async () => {
    await sandbox?.close();
    sandbox = undefined;
    await rm(directory, { recursive: true, force: true });
  }, CASE_TIMEOUT_MS);

  async function run(child: SandboxProcess) {
    await child.stdin.close().catch(() => undefined);
    const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited, new Response(child.stderr).text()]);
    return { stdout: stdout.trim(), exitCode: exit.exitCode };
  }

  /** The sandbox's label value, read from the container it runs commands in. */
  async function labelOf(current: DockerSandbox): Promise<string> {
    const { stdout } = await run(await current.spawn("cat", { args: ["/etc/hostname"] }));
    return (await engine<{ Config: { Labels: Record<string, string> } }>(`/containers/${stdout}/json`)).json().Config.Labels[LABEL]!;
  }

  async function count(kind: "containers" | "networks", label: string): Promise<number> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL}=${label}`] }));
    const query = kind === "containers" ? `/containers/json?all=true&filters=${filters}` : `/networks?filters=${filters}`;
    return (await engine<unknown[]>(query)).json().length;
  }

  it("creates one container, one proxy sidecar and one network for concurrent starts, and close() removes them", async () => {
    sandbox = new DockerSandbox({ root: directory, allowedDomains: ["example.com"] });
    await Promise.all([sandbox.start(), sandbox.start()]);
    const label = await labelOf(sandbox);
    expect(await count("containers", label)).toBe(2);
    expect(await count("networks", label)).toBe(1);
    await sandbox.close();
    expect(await count("containers", label)).toBe(0);
    expect(await count("networks", label)).toBe(0);
  }, CASE_TIMEOUT_MS);

  it("keeps output flowing after stdin closes", async () => {
    sandbox = new DockerSandbox({ root: directory });
    const child = await sandbox.spawn("sh", { args: ["-c", "cat; sleep 1; echo after"] });
    const writer = child.stdin.getWriter();
    // Empty writes must not end the input.
    await writer.write(new Uint8Array(0));
    await writer.write(new TextEncoder().encode("input\n"));
    await writer.close();
    expect(await run(child)).toEqual({ stdout: "input\nafter", exitCode: 0 });
  }, CASE_TIMEOUT_MS);

  it("reaches allowed domains only through the proxy", async () => {
    // The allowed host is the proxy itself, so no server has to be reachable from the engine's network.
    sandbox = new DockerSandbox({ root: directory, allowedDomains: ["localhost"] });
    const script = `const proxy = new URL(process.env.HTTP_PROXY);
const viaProxy = (url) => new Promise((done) => require("node:http").get({ host: proxy.hostname, port: proxy.port, path: url }, (reply) => done(reply.statusCode)).on("error", (error) => done(error.code)));
const direct = (url) => fetch(url, { signal: AbortSignal.timeout(${PROBE_TIMEOUT_MS}) }).then((reply) => reply.status, (error) => error.cause?.code ?? error.name);
Promise.all([viaProxy(\`http://localhost:\${proxy.port}/\`), viaProxy("http://example.org/"), direct("http://example.org/")]).then((results) => console.log(results.join(" ")));`;
    const [allowed, refused, direct] = (await run(await sandbox.spawn("node", { args: ["-e", script] }))).stdout.split(" ");
    // The proxy forwarded the allowed request to itself, which rejects a request without an absolute URL.
    expect(allowed).toBe(String(BAD_REQUEST));
    expect(refused).toBe(String(FORBIDDEN));
    expect(Number(direct)).toBeNaN();
  }, CASE_TIMEOUT_MS);
});
