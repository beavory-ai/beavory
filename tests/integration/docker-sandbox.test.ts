import { DockerSandbox } from "@beavory/sandbox";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { Engine } from "../../packages/sandbox/src/docker/engine.js";

const CASE_TIMEOUT_MS = 90_000, PING_TIMEOUT_MS = 2_000;
const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const IDLE_MS = 10_000;
const options = { allowedDomains: ["example.com"], idleMs: IDLE_MS, maxRunning: 1_000 };
// A Docker with Windows containers answers too, and cannot run the image.
const REACHABLE = await new Engine(SOCKET).send("GET", "/version", undefined, PING_TIMEOUT_MS).then(({ status, text }) => status === 200 && JSON.parse(text).Os === "linux", () => false);

/** A server process that runs one long command in the machine and prints a line once it runs. */
function server(name: string) {
  const script = `import { DockerSandbox } from "@beavory/sandbox";
const machine = new DockerSandbox(${JSON.stringify({ name, ...options })});
const child = await machine.spawn("sh", { args: ["-c", "echo $$ >> pids; echo ready; sleep 300"] });
for await (const chunk of child.stdout) process.stdout.write(chunk);`;
  return spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] });
}

it.runIf(REACHABLE)("shares a machine between processes, and stops it once the last of them was killed", async () => {
  const name = `integration ${randomUUID()}`;
  const servers = [server(name), server(name)];
  // Another client that never uses the machine, so it does not keep it running.
  const watcher = new Engine(SOCKET);
  const filters = encodeURIComponent(JSON.stringify({ label: [`beavory.machine=${name}`] }));
  const status = async () => (await watcher.call<{ State: string }[]>("GET", `/containers/json?all=true&filters=${filters}`))[0]?.State;
  try {
    await Promise.all(servers.map((child) => once(child.stdout!, "data")));
    servers[0]!.kill("SIGKILL");
    // The second still uses it, well past the idle time.
    await new Promise((done) => setTimeout(done, IDLE_MS * 2.5));
    expect(await status()).toBe("running");
    servers[1]!.kill("SIGKILL");
    await expect.poll(status, { timeout: IDLE_MS * 4, interval: 500 }).toBe("exited");
    // Both ran in one machine, whose files outlive them.
    const child = await new DockerSandbox({ name, ...options }).spawn("cat", { args: ["pids"] });
    expect((await new Response(child.stdout).text()).trim().split("\n")).toHaveLength(2);
  } finally {
    for (const child of servers) child.kill("SIGKILL");
    await new DockerSandbox({ name }).remove();
  }
}, CASE_TIMEOUT_MS);

/** Removes what a killed process left in Docker: the stopped containers and the network of its sandbox on `root`. */
async function removeLeft(root: string): Promise<void> {
  const engine = new Engine(SOCKET);
  const listed = await engine.call<{ Id: string; Labels: Record<string, string>; Mounts: { Source: string }[] }[]>("GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: ["beavory.sandbox"] }))}`);
  const id = listed.find(({ Mounts }) => Mounts.some(({ Source }) => Source.endsWith(basename(root))))?.Labels["beavory.sandbox"];
  if (!id) return;
  await Promise.all(listed.filter(({ Labels }) => Labels["beavory.sandbox"] === id).map(({ Id }) => engine.remove(`/containers/${Id}?force=true`)));
  await engine.remove(`/networks/beavory-sandbox-${id}`);
}

it.runIf(REACHABLE)("a DockerSandbox ends with the process that opened it", async () => {
  const root = await mkdtemp(join(homedir(), ".beavory-integration-"));
  const probe = new DockerSandbox({ root });
  const script = `import { DockerSandbox } from "@beavory/sandbox";
const sandbox = new DockerSandbox({ root: ${JSON.stringify(root)}, allowedDomains: ["example.com"] });
const child = await sandbox.spawn("sh", { args: ["-c", "echo alive > beat; while sleep 0.2; do date +%s%N > beat; done"] });
console.log("ready");
setInterval(() => {}, 1000);`;
  const beat = async () => new TextDecoder().decode(await probe.files.read("beat"));
  try {
    const killed = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] });
    await once(killed.stdout!, "data");
    await expect.poll(beat, { timeout: 5_000 }).toMatch(/^\d/);
    killed.kill("SIGKILL");
    await expect.poll(async () => await beat() === await new Promise((done) => setTimeout(done, 1_000)).then(beat), { timeout: 15_000 }).toBe(true);
  } finally {
    await probe.close();
    await removeLeft(root);
    await rm(root, { recursive: true, force: true });
  }
}, CASE_TIMEOUT_MS);
