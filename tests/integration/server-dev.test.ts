import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

async function project(packages = ["core", "server"]) {
  const root = await mkdtemp(join(tmpdir(), "tessar-dev-"));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules/@tessar"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  for (const name of packages)
    await symlink(resolve("packages", name), join(root, "node_modules/@tessar", name), process.platform === "win32" ? "junction" : "dir");
  return root;
}
function launch(root: string, env = process.env) {
  const child = spawn(process.execPath, [resolve("packages/cli/dist/bin.js"), "server"], {
    cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stdout = "", stderr = "";
  child.stdout!.on("data", value => { stdout += value; });
  child.stderr!.on("data", value => { stderr += value; });
  const exited = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  return {
    child, exited, output: () => ({ stdout, stderr }),
    async stop() { if (child.connected) { child.send("shutdown"); child.disconnect(); } await exited; },
  };
}
function freePort() {
  return new Promise<number>((done, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}
const listening = (output: () => { stdout: string }) =>
  expect.poll(() => /listening at/.test(output().stdout), { timeout: 10000 }).toBe(true);
async function agentIds(url: string) {
  try { return (await (await fetch(url + "/api/agents")).json() as { id: string }[]).map(agent => agent.id); }
  catch { return []; }
}
/** A project whose only Agent takes its id from src/agent-id.ts, served on a fixed port. */
async function reloadingProject(extra = "") {
  const root = await project();
  const port = await freePort();
  await writeFile(join(root, "src/agent-id.ts"), `export const id = "first";\n`);
  await writeFile(join(root, "src/index.ts"), `
import { Agent } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { Tessar } from "@tessar/server";
import { id } from "./agent-id.js";
${extra}
export default new Tessar({ agents: [new Agent({ id: process.env.TESSAR_DEV_AGENT ?? id, model: new ScriptedProvider([]) })], server: { port: ${port} } });
`);
  return { root, url: `http://127.0.0.1:${port}` };
}
async function remove(root: string) {
  if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw Error("Unsafe test cleanup");
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}

test("tessar server loads src/index.ts, .env and .js source imports, and serves Agent-only APIs", async () => {
  const root = await project();
  await writeFile(join(root, ".env"), "TESSAR_DEV_AGENT=cli-assistant\n");
  await writeFile(join(root, "src/model.ts"), `
import { ScriptedProvider } from "@tessar/core/testing";
class Settings { constructor(public readonly answer: string) {} }
export const model = new ScriptedProvider([{ text: new Settings("CLI answer").answer }]);
`);
  await writeFile(join(root, "src/index.ts"), `
import { Agent } from "@tessar/core";
import { Tessar } from "@tessar/server";
import { model } from "./model.js";
export default new Tessar({ agents: [new Agent({ id: process.env.TESSAR_DEV_AGENT!, model })],
  server: { port: 0, prefix: "/t", openapiPath: "/schema.json",
    configure(app) {
      app.addHook("onRequest", async (_request, reply) => { reply.header("x-host", "fastify"); });
      app.register(async plugin => { plugin.get("/health", async () => ({ ok: true })); });
    },
  } });
`);
  const guard = join(root, "no-hono.mjs");
  await writeFile(guard, `
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "hono" || specifier.startsWith("hono/") || specifier === "@hono/node-server")
    throw Error("Self-host imported Hono: " + specifier);
  return next(specifier, context);
} });
`);
  const host = launch(root, { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(guard).href}` });
  try {
    await expect.poll(() => host.output().stdout.match(/http:\/\/[^\s]+/)?.[0], { timeout: 10000 }).toBeTruthy();
    const url = host.output().stdout.match(/http:\/\/[^\s]+/)![0];
    const agents = await fetch(url + "/t/api/agents");
    expect((await agents.json())[0].id).toBe("cli-assistant");
    expect(agents.headers.get("x-host")).toBe("fastify");
    expect(await fetch(url + "/t/health").then(response => response.json())).toEqual({ ok: true });
    expect((await (await fetch(url + "/t/api/agents/cli-assistant")).json()).links).toEqual({});
    const result = await fetch(url + "/t/api/agents/cli-assistant/generate", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hi" }),
    });
    expect((await result.json()).status).toBe("completed");
    expect((await (await fetch(url + "/t/schema.json")).json()).openapi).toBe("3.1.0");
    await host.stop();
    expect(await host.exited).toBe(0);
  } finally { if (host.child.exitCode === null) await host.stop(); await remove(root); }
}, 20000);

test.each([false, true])("tessar server waits after a missing or invalid default entry (file exists: %s)", async exists => {
  const { root, url } = await reloadingProject();
  await rm(join(root, "src/index.ts"));
  if (exists) await writeFile(join(root, "src/index.ts"), "export default {};\n");
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stderr, { timeout: 10000 }).toContain(exists ? "default-export a Tessar instance" : "Expected src/index.ts");
    await expect.poll(() => host.output().stdout, { timeout: 5000 }).toContain("Exited with code 1. Waiting for changes…");
    expect(host.child.exitCode).toBeNull();
    await writeFile(join(root, "src/index.ts"), `
import { Agent } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { Tessar } from "@tessar/server";
export default new Tessar({ agents: [new Agent({ id: "fixed", model: new ScriptedProvider([]) })], server: { port: ${new URL(url).port} } });
`);
    await expect.poll(() => agentIds(url), { timeout: 15000 }).toEqual(["fixed"]);
    await host.stop();
    expect(await host.exited).toBe(0);
  } finally { if (host.child.exitCode === null) await host.stop(); await remove(root); }
}, 30000);

test("tessar server says to install @tessar/server when it is missing", async () => {
  const root = await project(["core"]);
  await writeFile(join(root, "src/index.ts"), "export default {};\n");
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stderr, { timeout: 10000 }).toContain("Install @tessar/server: npm install @tessar/server");
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar server reloads src/index.ts on the same port after an edit", async () => {
  const { root, url } = await reloadingProject();
  const host = launch(root);
  try {
    await listening(host.output);
    expect(await agentIds(url)).toEqual(["first"]);
    await writeFile(join(root, "src/agent-id.ts"), `export const id = "second";\n`);
    await expect.poll(() => agentIds(url), { timeout: 15000 }).toEqual(["second"]);
    expect(host.output().stdout).toContain("Reloading (src/agent-id.ts)");
    await host.stop();
    expect(await host.exited).toBe(0);
  } finally { if (host.child.exitCode === null) await host.stop(); await remove(root); }
}, 30000);

test("tessar server reloads when .env changes", async () => {
  const { root, url } = await reloadingProject();
  await writeFile(join(root, ".env"), "TESSAR_DEV_AGENT=from-env\n");
  const host = launch(root);
  try {
    await listening(host.output);
    expect(await agentIds(url)).toEqual(["from-env"]);
    await writeFile(join(root, ".env"), "TESSAR_DEV_AGENT=changed-env\n");
    await expect.poll(() => agentIds(url), { timeout: 15000 }).toEqual(["changed-env"]);
    expect(host.output().stdout).toContain("Reloading (.env)");
  } finally { await host.stop(); await remove(root); }
}, 30000);

test("tessar server kills a runner that ignores shutdown and still reloads", async () => {
  // The interval keeps the old runner alive after it shuts Tessar down and disconnects.
  const { root, url } = await reloadingProject("setInterval(() => {}, 1000);");
  const host = launch(root);
  try {
    await listening(host.output);
    const edited = Date.now();
    await writeFile(join(root, "src/agent-id.ts"), `export const id = "second";\n`);
    await expect.poll(() => agentIds(url), { timeout: 15000, interval: 100 }).toEqual(["second"]);
    expect(Date.now() - edited).toBeGreaterThanOrEqual(4500);
  } finally { await host.stop(); await remove(root); }
}, 30000);
