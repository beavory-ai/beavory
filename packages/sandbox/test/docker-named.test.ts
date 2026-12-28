import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Engine } from "../src/docker/engine.js";
import { prepareImage } from "../src/docker/image.js";
import { DockerSandbox, type DockerSandboxOptions, type Sandbox } from "../src/index.js";
import { sandboxConformance } from "../src/testing/index.js";

const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const CASE_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 600_000;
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
type Options = Partial<Extract<DockerSandboxOptions, { name: string }>>;
const named = ({ name = fresh(), ...options }: Options = {}) => new DockerSandbox({ name, maxRunning: PLENTY, allowedDomains: [], ...REMOTE, ...options });
const started = async (options?: Options) => {
  const sandbox = named(options);
  await sandbox.start();
  return sandbox;
};

async function run(sandbox: Sandbox, command: string) {
  const child = await sandbox.spawn("sh", { args: ["-c", command] });
  await child.stdin.close().catch(() => undefined);
  const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited, new Response(child.stderr).text()]);
  return { stdout: stdout.trim(), exitCode: exit.exitCode };
}
const status = async (name: string) => {
  const filters = encodeURIComponent(JSON.stringify({ label: [`beavory.machine=${name}`] }));
  return (await engine.call<{ State: string }[]>("GET", `/containers/json?all=true&filters=${filters}`))[0]?.State;
};

// The first build of the image takes longer than one case may.
beforeAll(async () => {
  if (REACHABLE) await prepareImage(engine);
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  if (REACHABLE) await Promise.all(names.map((name) => named({ name }).remove()));
}, CASE_TIMEOUT_MS);

it("rejects bad options", () => {
  const name = "a";
  for (const options of [
    null, {}, { name, root: "." }, { root: ".", idleMs: false }, { root: ".", host: "docker.example" }, { name, denyRead: [".env"] },
    { name: "" }, { name: " " }, { name: "a\0b" }, { name: 5 }, { name: "a".repeat(257) },
    { name, idleMs: 9_999 }, { name, idleMs: true }, { name, maxRunning: 0 }, { name, waitMs: -1 }, { name, port: 2376 },
    ...[{ cpus: 0 }, { setup: " " }, { env: { A: 1 } }, { env: { "A=B": "c" } }].flatMap((option) => [{ name, ...option }, { root: ".", ...option }]),
  ]) expect(() => new DockerSandbox(options as unknown as DockerSandboxOptions), JSON.stringify(options)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("rejects with SandboxUnavailable when no Docker answers", async () => {
  const nowhere = process.platform === "win32" ? `//./pipe/beavory-${randomUUID()}` : `/tmp/beavory-${randomUUID()}.sock`;
  await expect(new DockerSandbox({ name: "a", socketPath: nowhere }).start()).rejects.toMatchObject({ code: "SandboxUnavailable" });
});

describe.runIf(REACHABLE)("DockerSandbox with a name", () => {
  // Docker elsewhere cannot reach the server these cases start on this machine; "applies changed network rules" covers the proxy there.
  sandboxConformance("DockerSandbox with a name", ({ allowedDomains = [], deniedDomains }) => named({ allowedDomains, deniedDomains }), { hostName: "host.docker.internal", allowedDomains: !REMOTE });

  it("is one sandbox for everyone who opens the name at once", async () => {
    const name = fresh();
    const sandboxes = Array.from({ length: 4 }, () => named({ name }));
    await Promise.all(sandboxes.map((sandbox) => sandbox.start()));
    await run(sandboxes[0]!, "echo shared > file");
    for (const sandbox of sandboxes) expect((await run(sandbox, "cat file")).stdout).toBe("shared");
  }, CASE_TIMEOUT_MS);

  it("keeps names apart, whatever characters they hold", async () => {
    const base = fresh();
    const values = [base, base.toUpperCase(), `${base}/../x`, `${base} é|"'$(id)`];
    names.push(...values);
    const [first, ...others] = values.map((name) => named({ name }));
    await run(first!, "echo secret > file; echo secret > /tmp/file");
    for (const { stdout } of await Promise.all(others.map((sandbox) => run(sandbox, "cat file /tmp/file")))) expect(stdout).toBe("");
  }, CASE_TIMEOUT_MS);

  it("close() ends only its own commands and leaves the sandbox to others", async () => {
    const name = fresh();
    const [mine, theirs] = [named({ name }), named({ name })];
    const [ending, staying] = [await mine.spawn("sleep", { args: ["60"] }), await theirs.spawn("sh", { args: ["-c", "sleep 3; echo done"] })];
    await mine.close();
    expect(await ending.exited).toEqual({ exitCode: 137, signal: null });
    expect(await new Response(staying.stdout).text()).toBe("done\n");
    await expect(mine.spawn("true")).rejects.toMatchObject({ code: "SandboxClosed" });
  }, CASE_TIMEOUT_MS);

  it("stop() keeps files, and the next command starts the sandbox again", async () => {
    const name = fresh();
    const sandbox = named({ name });
    await run(sandbox, "echo kept > file");
    const command = await sandbox.spawn("sleep", { args: ["60"] });
    await named({ name }).stop();
    expect((await command.exited).exitCode).not.toBe(0);
    expect(await status(name)).toBe("exited");
    expect((await run(sandbox, "cat file")).stdout).toBe("kept");
    expect(await status(name)).toBe("running");
  }, CASE_TIMEOUT_MS);

  it("remove() deletes everything, and the name starts over", async () => {
    const name = fresh();
    const [before, remover] = [named({ name }), named({ name })];
    await run(before, "echo old > file");
    const command = await remover.spawn("sh", { args: ["-c", "echo ready; sleep 60"] });
    // Docker reports 128 for a command whose container goes away before it runs.
    await command.stdout.getReader().read();
    await remover.remove();
    expect(await command.exited).toEqual({ exitCode: 137, signal: null });
    await expect(remover.spawn("true")).rejects.toMatchObject({ code: "SandboxClosed" });
    // Others are told instead of finding themselves in an empty sandbox.
    await expect(before.spawn("true")).rejects.toMatchObject({ code: "SandboxUnavailable" });
    expect((await run(named({ name }), "cat file")).stdout).toBe("");
    // Neither needs the sandbox to exist, and removing it while it starts leaves nothing.
    const unknown = fresh();
    await named({ name: unknown }).stop();
    const starting = named({ name: unknown });
    await Promise.all([starting.start(), starting.remove()]);
    await Promise.all([named({ name: unknown }).remove(), named({ name: unknown }).remove()]);
    expect(await status(unknown)).toBeUndefined();
  }, CASE_TIMEOUT_MS);

  it("has the tools to install what a task needs, without root", async () => {
    const machine = named();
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
    const [one, two] = await Promise.all([started({ setup }), started({ setup })]);
    const read = "cat /etc/setup-user /etc/setup-text /etc/setup-time; touch ~/tools/ready ~/tools/mine && echo writable";
    const { stdout } = await run(one, read);
    expect(stdout).toMatch(/^0\nit's "\/root" é\d+\nwritable$/);
    expect((await run(two, read)).stdout).toBe(stdout);
    expect((await run(named({ setup }), read)).stdout).toBe(stdout);
  }, 5 * CASE_TIMEOUT_MS);

  it("says why setup failed", async () => {
    await expect(started({ setup: "echo the reason; false\necho not reached" })).rejects.toMatchObject({ code: "SandboxUnavailable", message: expect.stringMatching(/the reason(?![^]*\nnot reached)/) });
  }, CASE_TIMEOUT_MS);

  it("opens the public internet by default, but no private network", async () => {
    const machine = named({ allowedDomains: undefined });
    // The proxy's own answer for a host it refuses, without needing the internet here.
    expect((await run(machine, "curl -s -m 5 -o /dev/null -w '%{http_code}' http://169.254.169.254/; echo; echo $HTTP_PROXY")).stdout).toBe("403\nhttp://beavory-proxy:3128");
  }, CASE_TIMEOUT_MS);

  it("gives every command env, which spawn() can override", async () => {
    const machine = named({ env: { LEVEL: "all", REGION: "eu" } });
    const child = await machine.spawn("sh", { args: ["-c", "echo $LEVEL $REGION $HOME"], env: { LEVEL: "one" } });
    expect(await new Response(child.stdout).text()).toBe("one eu /home/user\n");
  }, CASE_TIMEOUT_MS);

  it("stops an unused machine by itself, but never one with a command running", async () => {
    const idleMs = 10_000;
    const [busy, unused] = [fresh(), fresh()];
    const working = await started({ name: busy, idleMs });
    const command = working.spawn("sh", { args: ["-c", "sleep 28; echo finished"] });
    await run(named({ name: unused, idleMs }), "echo kept > /home/user/file");
    await new Promise((done) => setTimeout(done, 22_000));
    expect([await status(busy), await status(unused)]).toEqual(["running", "exited"]);
    expect(await new Response((await command).stdout).text()).toBe("finished\n");
    expect((await run(named({ name: unused, idleMs }), "cat file")).stdout).toBe("kept");
  }, CASE_TIMEOUT_MS);

  it("makes room by stopping the machine unused longest, waits while all are busy, and then gives up", async () => {
    // Leftovers of the cases above would be the ones unused longest.
    await Promise.all(names.map((name) => named({ name }).stop()));
    const options = { maxRunning: 2, idleMs: 60_000 };
    const [first, second, third, fourth] = [fresh(), fresh(), fresh(), fresh()];
    await started({ ...options, name: first });
    const busy = await named({ ...options, name: second }).spawn("sleep", { args: ["100"] });
    const [waiting, impatient] = [started({ ...options, name: third }), started({ ...options, name: fourth, waitMs: 1_000 })];
    await expect(impatient).rejects.toMatchObject({ code: "SandboxCapacity" });
    expect([await status(first), await status(third)]).toEqual(["running", "created"]);
    // Unused for three signs of life, the first makes room.
    await waiting;
    expect(await Promise.all([first, second, third].map(status))).toEqual(["exited", "running", "running"]);
    await busy.kill();
  }, CASE_TIMEOUT_MS);

  it("never stops a machine with idleMs false by itself", async () => {
    await Promise.all(names.map((name) => named({ name }).stop()));
    const name = fresh();
    await started({ name, idleMs: false });
    await new Promise((done) => setTimeout(done, 3_000));
    await expect(started({ idleMs: 10_000, maxRunning: 1, waitMs: 1_000 })).rejects.toMatchObject({ code: "SandboxCapacity" });
    expect(await status(name)).toBe("running");
    await named({ name }).stop();
  }, CASE_TIMEOUT_MS);

  it("runs commands as a plain user who cannot reach the machine's bookkeeping", async () => {
    const machine = named();
    expect((await run(machine, "id -u; pwd; echo $HOME")).stdout).toBe("1000\n/home/user\n/home/user");
    expect((await run(machine, "touch /run/beavory/beat || rm -rf /run/beavory")).exitCode).not.toBe(0);
  }, CASE_TIMEOUT_MS);

  it("lets no machine reach another or the open network", async () => {
    const [one, two] = await Promise.all([started({ allowedDomains: ["*"] }), started({ allowedDomains: ["*"] })]);
    const server = await one.spawn("node", { args: ["-e", "require('node:http').createServer((q, r) => r.end('leak')).listen(8080, '0.0.0.0', () => console.log(Object.values(require('node:os').networkInterfaces()).flat().find((a) => !a.internal).address))"] });
    const reader = server.stdout.getReader();
    const address = new TextDecoder().decode((await reader.read()).value).trim();
    expect(address).toMatch(/^10\./);
    const get = (env: string) => run(two, `NODE_USE_ENV_PROXY=${env} node -e "fetch('http://${address}:8080', { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), (e) => 'refused').then(console.log)"`);
    expect((await Promise.all([get("0"), get("1")])).map(({ stdout }) => stdout)).not.toContain("leak");
    await one.close();
  }, CASE_TIMEOUT_MS);

  it("lets commands reach their own servers although a proxy is set", async () => {
    const machine = named({ allowedDomains: ["example.com"] });
    const { stdout } = await run(machine, `python -m http.server 8080 >/dev/null 2>&1 & sleep 1
curl -s -o /dev/null -w '%{http_code} ' http://localhost:8080/; node -e "fetch('http://localhost:8080').then((r) => console.log(r.status), console.log)"; kill $!`);
    expect(stdout).toBe("200 200");
  }, CASE_TIMEOUT_MS);

  it("applies changed network rules to an existing machine", async () => {
    const name = fresh();
    // The proxy forwards an allowed localhost to itself, which answers 400 to a request without a full URL.
    const script = `node -e "const p = new URL(process.env.HTTP_PROXY); require('node:http').get({ host: p.hostname, port: p.port, path: 'http://localhost:3128/' }, (r) => console.log(r.statusCode)).on('error', () => console.log('none'))"`;
    const code = async (allowedDomains: string[]) => (await run(named({ name, allowedDomains }), script)).stdout;
    expect(await code(["localhost"])).toBe("400");
    expect(await code(["example.com"])).toBe("403");
    expect(await code([])).toBe("none");
    expect(await code(["localhost"])).toBe("400");
  }, CASE_TIMEOUT_MS);
});
