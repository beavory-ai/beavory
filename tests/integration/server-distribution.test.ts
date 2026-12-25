import { expect, test } from "vitest";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname } from "node:path";

const execute = promisify(execFile);
async function command(args: string[], cwd: string) {
  let executable = "pnpm";
  if (process.platform === "win32") {
    const launcher = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
      .flatMap(path => [join(path, "node_modules/pnpm/bin/pnpm.mjs"), join(path, "../pnpm/bin/pnpm.mjs")]).find(existsSync);
    if (!launcher) throw Error("Missing pnpm JavaScript CLI");
    executable = process.execPath; args = [launcher, ...args];
  }
  return execute(executable, args, { cwd, windowsHide: true, timeout: 45000, env: { ...process.env, CI: "true" } })
    .catch((error: { message: string; stdout?: string; stderr?: string }) => { throw Error(`${error.message}\n${error.stdout ?? ""}\n${error.stderr ?? ""}`); });
}

test("server tarball installs independently and public declarations compile", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-server-package-"));
  try {
    const archives: string[] = [];
    for (const path of ["packages/core", "packages/server", "integrations/auth/api-key"]) {
      await execute(process.execPath, [resolve("scripts/copy-license.mjs")], { cwd: resolve(path), windowsHide: true });
      const packed = await command(["pack", "--config.ignore-scripts=true", "--json", "--pack-destination", directory], resolve(path));
      archives.push(resolve(directory, JSON.parse(packed.stdout).filename));
    }
    const external: Record<string, string> = {};
    const zodPack = await command(["pack", "--config.ignore-scripts=true", "--config.manage-package-manager-versions=false", "--json", "--pack-destination", directory], realpathSync(resolve("node_modules/zod")));
    external.zod = `file:${resolve(directory, JSON.parse(zodPack.stdout).filename)}`;
    const project = join(directory, "application"); await mkdir(project);
    const workspaceServer = JSON.parse(await readFile(resolve("packages/server/package.json"), "utf8"));
    await writeFile(join(project, "package.json"), JSON.stringify({
      private: true, type: "module", packageManager: "pnpm@11.5.3",
      dependencies: { "@beavory/core": `file:${archives[0]}`, "@beavory/server": `file:${archives[1]}`, "@beavory/auth-api-key": `file:${archives[2]}`, fastify: workspaceServer.dependencies.fastify, zod: external.zod }
    }));
    await writeFile(join(project, "pnpm-workspace.yaml"), JSON.stringify({ overrides: external }));
    await command(["install", "--prefer-offline", "--ignore-scripts"], project);
    const manifest = JSON.parse(await readFile(join(project, "node_modules/@beavory/server/package.json"), "utf8"));
    expect(manifest.peerDependencies["@beavory/core"]).not.toContain("workspace:");
    expect(manifest.exports["./standalone"]).toBeUndefined();
    expect(manifest.exports["./self-host"]).toBeUndefined();
    for (const adapter of ["./hono", "./express", "./fastify"]) {
      expect(existsSync(join(project, "node_modules/@beavory/server", manifest.exports[adapter].import))).toBe(true);
      expect(existsSync(join(project, "node_modules/@beavory/server", manifest.exports[adapter].types))).toBe(true);
    }
    expect(Object.keys(manifest.dependencies)).toEqual(["fastify"]);
    expect(manifest.peerDependenciesMeta.hono.optional).toBe(true);
    const installed = await readdir(join(project, "node_modules/.pnpm"));
    expect(installed.some(name => /^(?:hono|@hono\+node-server|express|@nestjs\+core)@/.test(name))).toBe(false);
    const authManifest = JSON.parse(await readFile(join(project, "node_modules/@beavory/auth-api-key/package.json"), "utf8"));
    expect(authManifest.peerDependencies["@beavory/server"]).not.toContain("workspace:");
    expect(existsSync(join(project, "node_modules/jose"))).toBe(false);
    expect(await readFile(join(project, "node_modules/@beavory/server/LICENSE"), "utf8")).toContain("Apache");
    await writeFile(join(project, "usage.ts"), `
import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { ApiKeyAuth } from "@beavory/auth-api-key";
import { Beavory, BeavoryServerAdapter } from "@beavory/server";
import Fastify from "fastify";
import { BeavoryServer as FastifyServer } from "@beavory/server/fastify";
import type { BeavoryRequestHandler } from "@beavory/server";
const beavory = new Beavory({ agents: [new Agent({id:"packed",model:new MockModel([])})], server:{
  auth: { provider: new ApiKeyAuth({ key: "packed-key-of-at-least-thirty-two-bytes", identity: { id: "packed-user" } }), scope: user => ({ userId: user.id }) } } });
class Adapter extends BeavoryServerAdapter<{ handler?: BeavoryRequestHandler }> {
  protected registerHandler(handler: BeavoryRequestHandler) { this.app.handler = handler; }
}
const app: { handler?: BeavoryRequestHandler } = {};
const host = new Adapter({ app, beavory });
await host.init();
if ((await app.handler!(new Request("http://test/api/agents"))).status !== 401) throw new Error("Auth bypass");
if ((await app.handler!(new Request("http://test/api/agents", { headers: { authorization: "Bearer packed-key-of-at-least-thirty-two-bytes" } }))).status !== 200) throw new Error("Auth failed");
await host.shutdown();
const fastify = Fastify();
const integrated = new FastifyServer({ app: fastify, beavory, prefix: "/beavory" });
await integrated.init();
const result = await fastify.inject({ url: "/beavory/api/agents", headers: { authorization: "Bearer packed-key-of-at-least-thirty-two-bytes" } });
if (result.statusCode !== 200 || result.json()[0].id !== "packed") throw new Error("Fastify adapter failed");
await fastify.close();
await beavory.shutdown();
`);
    await execute(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2023", "--module", "NodeNext", "usage.ts"], { cwd: project, windowsHide: true });
    await execute(process.execPath, ["usage.ts"], { cwd: project, windowsHide: true, timeout: 10000 });
    // A developer starts the standalone host from their own code.
    await writeFile(join(project, "serve.mjs"), `
import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "@beavory/server";
const beavory = new Beavory({ agents: [new Agent({ id: "packed", model: new MockModel([]) })],
  server: { configure(app) {
    app.register(async plugin => { plugin.get("/health", async () => ({ status: "fastify" })); });
  } },
});
const server = await beavory.listen(0);
console.log("Beavory listening at " + server.url);
process.once("message", () => void server.shutdown());
`);
    const host = spawn(process.execPath, ["serve.mjs"], {
      cwd: project, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    });
    const exited = new Promise<number | null>((resolve, reject) => { host.once("exit", resolve); host.once("error", reject); });
    let stdout = "", stderr = "";
    host.stdout!.on("data", chunk => { stdout += chunk; });
    host.stderr!.on("data", chunk => { stderr += chunk; });
    try {
      await expect.poll(() => stdout.match(/Beavory listening at (http:\/\/[^\s]+)/)?.[1], { timeout: 10000 }).toBeTruthy();
      const baseURL = stdout.match(/Beavory listening at (http:\/\/[^\s]+)/)![1];
      expect(await fetch(baseURL + "/health").then(response => response.json())).toEqual({ status: "fastify" });
      expect(await fetch(baseURL + "/api/agents").then(response => response.json())).toMatchObject([{ id: "packed" }]);
    } finally {
      if (host.connected) { host.send("shutdown"); host.disconnect(); }
      expect(await exited, stderr).toBe(0);
    }
  } finally {
    if (!resolve(directory).startsWith(resolve(tmpdir()) + (process.platform === "win32" ? "\\" : "/"))) throw Error("Unsafe cleanup");
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}, 90000);
