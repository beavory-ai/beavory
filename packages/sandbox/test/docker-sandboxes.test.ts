import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Engine } from "../src/docker/engine.js";
import { DockerSandboxes, type DockerSandboxesOptions, type Sandbox } from "../src/index.js";
import { sandboxConformance, sandboxProviderConformance } from "../src/testing/index.js";

const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const CASE_TIMEOUT_MS = 120_000;
// Runs the suite on Docker on another machine: BEAVORY_TEST_DOCKER_HOST=name:port, and a directory with ca.pem, cert.pem and key.pem.
const [host, port] = process.env.BEAVORY_TEST_DOCKER_HOST?.split(":") ?? [];
const pem = (name: string) => readFileSync(join(process.env.BEAVORY_TEST_DOCKER_CERTS!, `${name}.pem`));
const REMOTE = host === undefined ? undefined : { host, port: Number(port), ca: pem("ca"), cert: pem("cert"), key: pem("key") };
const engine = new Engine(REMOTE ?? SOCKET);
const REACHABLE = await engine.send("GET", "/version", undefined, 2_000).then(({ status, text }) => status === 200 && JSON.parse(text).Os === "linux", () => false);
// A limit of this suite's own would count machines of other suites on the same Docker.
const PLENTY = 1_000;
const names: string[] = [];
const fresh = () => {
  const name = `test ${randomUUID()}`;
  names.push(name);
  return name;
};
const provider = (options: DockerSandboxesOptions = {}) => new DockerSandboxes({ maxRunning: PLENTY, allowedDomains: [], ...REMOTE, ...options });

async function run(sandbox: Sandbox, command: string) {
  const child = await sandbox.spawn("sh", { args: ["-c", command] });
  await child.stdin.close().catch(() => undefined);
  const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited, new Response(child.stderr).text()]);
  return { stdout: stdout.trim(), exitCode: exit.exitCode };
}
const status = async (name: string) => (await provider().list({ limit: 200 })).items.find((item) => item.name === name)?.status;

afterAll(async () => {
  if (REACHABLE) await Promise.all(names.map((name) => provider().remove(name)));
}, CASE_TIMEOUT_MS);

it("rejects bad options", () => {
  for (const options of [{ idleMs: 9_999 }, { idleMs: true }, { maxRunning: 0 }, { waitMs: -1 }, { cpus: 0 }, { image: "" }, { setup: " " }, { env: { A: 1 } }, { env: { "A=B": "c" } }, { port: 2376 }, null])
    expect(() => new DockerSandboxes(options as DockerSandboxesOptions), JSON.stringify(options)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("rejects get() with SandboxUnavailable when no Docker answers", async () => {
  const nowhere = process.platform === "win32" ? `//./pipe/beavory-${randomUUID()}` : `/tmp/beavory-${randomUUID()}.sock`;
  await expect(new DockerSandboxes({ socketPath: nowhere }).get("a")).rejects.toMatchObject({ code: "SandboxUnavailable" });
});

describe.runIf(REACHABLE)("DockerSandboxes with Docker", () => {
  sandboxProviderConformance("DockerSandboxes", () => provider());
  // Docker elsewhere cannot reach the server these cases start on this machine; "applies changed network rules" covers the proxy there.
  sandboxConformance("A machine of DockerSandboxes", ({ allowedDomains, deniedDomains }) => provider({ allowedDomains, deniedDomains }).get(fresh()), { hostName: "host.docker.internal", allowedDomains: !REMOTE });

  it("has the tools to install what a task needs, without root", async () => {
    const machine = await provider().get(fresh());
    // A package with C code, built, installed and used from the home directory.
    const { stdout, exitCode } = await run(machine, `set -e; git --version >/dev/null; npm --version >/dev/null; cc --version >/dev/null; mkdir pkg; cd pkg
printf '#include <Python.h>\\nstatic struct PyModuleDef m = {PyModuleDef_HEAD_INIT, "native", 0, -1, 0};\\nPyMODINIT_FUNC PyInit_native(void) { return PyModule_Create(&m); }' > native.c
cc -shared -fPIC $(python3-config --includes) native.c -o native.so; python -c 'import native; print(native.__name__)'
echo '{"name":"tool","version":"1.0.0","bin":"tool.js"}' > package.json; printf '#!/usr/bin/env node\\nconsole.log("installed")' > tool.js; npm install -g . >/dev/null; tool`);
    expect({ stdout, exitCode }).toEqual({ stdout: "native\ninstalled", exitCode: 0 });
  }, 5 * CASE_TIMEOUT_MS);

  it("runs setup once as root, for every new sandbox", async () => {
    // The date differs if it ran again; the odd characters show the script arrives unchanged.
    const setup = `id -u > /etc/setup-user
printf '%s' "it's \\"$HOME\\" é" > /etc/setup-text; date +%s%N > /etc/setup-time
mkdir -p /home/user/tools; touch /home/user/tools/ready`;
    const machines = provider({ setup });
    const [one, two] = await Promise.all([machines.get(fresh()), machines.get(fresh())]);
    const read = "cat /etc/setup-user /etc/setup-text /etc/setup-time; touch ~/tools/ready ~/tools/mine && echo writable";
    const { stdout } = await run(one, read);
    expect(stdout).toMatch(/^0\nit's "\/root" é\d+\nwritable$/);
    expect((await run(two, read)).stdout).toBe(stdout);
    expect((await run(await provider({ setup }).get(fresh()), read)).stdout).toBe(stdout);
  }, 5 * CASE_TIMEOUT_MS);

  it("says why setup failed", async () => {
    await expect(provider({ setup: "echo the reason; false\necho not reached" }).get(fresh())).rejects.toMatchObject({ code: "SandboxUnavailable", message: expect.stringMatching(/the reason(?![^]*\nnot reached)/) });
  }, CASE_TIMEOUT_MS);

  it("opens the public internet by default, but no private network", async () => {
    const machine = await provider({ allowedDomains: undefined }).get(fresh());
    // The proxy's own answer for a host it refuses, without needing the internet here.
    expect((await run(machine, "curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.169.254/; echo; echo $HTTP_PROXY")).stdout).toBe("403\nhttp://beavory-proxy:3128");
  }, CASE_TIMEOUT_MS);

  it("gives every command env, which spawn() can override", async () => {
    const machine = await provider({ env: { LEVEL: "all", REGION: "eu" } }).get(fresh());
    const child = await machine.spawn("sh", { args: ["-c", "echo $LEVEL $REGION $HOME"], env: { LEVEL: "one" } });
    expect(await new Response(child.stdout).text()).toBe("one eu /home/user\n");
  }, CASE_TIMEOUT_MS);

  it("stops an unused machine by itself, but never one with a command running", async () => {
    const machines = provider({ idleMs: 10_000 });
    const [busy, unused] = [fresh(), fresh()];
    const working = await machines.get(busy);
    const command = working.spawn("sh", { args: ["-c", "sleep 28; echo finished"] });
    await run(await machines.get(unused), "echo kept > /home/user/file");
    await new Promise((done) => setTimeout(done, 22_000));
    expect([await status(busy), await status(unused)]).toEqual(["running", "stopped"]);
    expect(await new Response((await command).stdout).text()).toBe("finished\n");
    expect((await run(await machines.get(unused), "cat file")).stdout).toBe("kept");
  }, CASE_TIMEOUT_MS);

  it("makes room by stopping the machine unused longest, waits while all are busy, and then gives up", async () => {
    // Leftovers of the cases above would be the ones unused longest.
    await Promise.all(names.map((name) => provider().stop(name)));
    const options = { maxRunning: 2, idleMs: 60_000 };
    const [first, second, third, fourth] = [fresh(), fresh(), fresh(), fresh()];
    await provider(options).get(first);
    const busy = await (await provider(options).get(second)).spawn("sleep", { args: ["100"] });
    const [waiting, impatient] = [provider(options).get(third), provider({ ...options, waitMs: 1_000 }).get(fourth)];
    await expect(impatient).rejects.toMatchObject({ code: "SandboxCapacity" });
    expect([await status(first), await status(third)]).toEqual(["running", "stopped"]);
    // Unused for three signs of life, the first makes room.
    await waiting;
    expect(await Promise.all([first, second, third].map(status))).toEqual(["stopped", "running", "running"]);
    await busy.kill();
  }, CASE_TIMEOUT_MS);

  it("never stops a machine with idleMs false by itself", async () => {
    await Promise.all(names.map((name) => provider().stop(name)));
    const name = fresh();
    await provider({ idleMs: false }).get(name);
    await new Promise((done) => setTimeout(done, 3_000));
    await expect(provider({ idleMs: 10_000, maxRunning: 1, waitMs: 1_000 }).get(fresh())).rejects.toMatchObject({ code: "SandboxCapacity" });
    expect(await status(name)).toBe("running");
    await provider().stop(name);
  }, CASE_TIMEOUT_MS);

  it("runs commands as a plain user who cannot reach the machine's bookkeeping", async () => {
    const machine = await provider().get(fresh());
    expect((await run(machine, "id -u; pwd; echo $HOME")).stdout).toBe("1000\n/home/user\n/home/user");
    expect((await run(machine, "touch /run/beavory/beat || rm -rf /run/beavory")).exitCode).not.toBe(0);
  }, CASE_TIMEOUT_MS);

  it("lets no machine reach another or the open network", async () => {
    const machines = provider({ allowedDomains: ["*"] });
    const [one, two] = await Promise.all([machines.get(fresh()), machines.get(fresh())]);
    const server = await one.spawn("node", { args: ["-e", "require('node:http').createServer((q, r) => r.end('leak')).listen(8080, '0.0.0.0', () => console.log(Object.values(require('node:os').networkInterfaces()).flat().find((a) => !a.internal).address))"] });
    const reader = server.stdout.getReader();
    const address = new TextDecoder().decode((await reader.read()).value).trim();
    expect(address).toMatch(/^10\./);
    const get = (env: string) => run(two, `NODE_USE_ENV_PROXY=${env} node -e "fetch('http://${address}:8080', { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), (e) => 'refused').then(console.log)"`);
    expect((await Promise.all([get("0"), get("1")])).map(({ stdout }) => stdout)).not.toContain("leak");
    await one.close();
  }, CASE_TIMEOUT_MS);

  it("lets commands reach their own servers although a proxy is set", async () => {
    const machine = await provider({ allowedDomains: ["example.com"] }).get(fresh());
    const { stdout } = await run(machine, `python -m http.server 8080 >/dev/null 2>&1 & sleep 1
curl -s -o /dev/null -w '%{http_code} ' http://localhost:8080/; node -e "fetch('http://localhost:8080').then((r) => console.log(r.status), console.log)"; kill $!`);
    expect(stdout).toBe("200 200");
  }, CASE_TIMEOUT_MS);

  it("applies changed network rules to an existing machine", async () => {
    const name = fresh();
    const reach = async (machines: DockerSandboxes) =>
      (await run(await machines.get(name), `NODE_USE_ENV_PROXY=1 node -e "fetch('http://localhost:3128/', { signal: AbortSignal.timeout(3000) }).then((r) => r.status, () => 'none').then(console.log)"`)).stdout;
    // The proxy forwards an allowed localhost to itself, which answers 400 to a request without a full URL.
    const script = `node -e "const p = new URL(process.env.HTTP_PROXY); require('node:http').get({ host: p.hostname, port: p.port, path: 'http://localhost:3128/' }, (r) => console.log(r.statusCode)).on('error', () => console.log('none'))"`;
    const code = async (machines: DockerSandboxes) => (await run(await machines.get(name), script)).stdout;
    expect(await code(provider({ allowedDomains: ["localhost"] }))).toBe("400");
    expect(await code(provider({ allowedDomains: ["example.com"] }))).toBe("403");
    expect(await reach(provider())).toBe("none");
    expect(await code(provider())).toBe("none");
    expect(await code(provider({ allowedDomains: ["localhost"] }))).toBe("400");
  }, CASE_TIMEOUT_MS);
});
