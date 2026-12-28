import { DockerSandbox, DockerSandboxProvider } from "@beavory/sandbox";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const CASE_TIMEOUT_MS = 90_000;
const IDLE_MS = 10_000;
const options = { allowedDomains: ["example.com"], idleMs: IDLE_MS, maxRunning: 1_000 };
const sandboxes = new DockerSandboxProvider(options);
const REACHABLE = await sandboxes.list().then(() => true, () => false);

/** A server process that runs one long command in the machine and prints a line once it runs. */
function server(name: string) {
  const script = `import { DockerSandboxProvider } from "@beavory/sandbox";
const machine = await new DockerSandboxProvider(${JSON.stringify(options)}).get(${JSON.stringify(name)});
const child = await machine.spawn("sh", { args: ["-c", "echo $$ >> pids; echo ready; sleep 300"] });
for await (const chunk of child.stdout) process.stdout.write(chunk);`;
  return spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] });
}

it.runIf(REACHABLE)("shares a machine between processes, and stops it once the last of them was killed", async () => {
  const name = `integration ${randomUUID()}`;
  const servers = [server(name), server(name)];
  const status = async () => (await sandboxes.list({ limit: 200 })).items.find((item) => item.name === name)?.status;
  try {
    await Promise.all(servers.map((child) => once(child.stdout!, "data")));
    servers[0]!.kill("SIGKILL");
    // The second still uses it, well past the idle time.
    await new Promise((done) => setTimeout(done, IDLE_MS * 2.5));
    expect(await status()).toBe("running");
    servers[1]!.kill("SIGKILL");
    await expect.poll(status, { timeout: IDLE_MS * 4, interval: 500 }).toBe("stopped");
    // Both ran in one machine, whose files outlive them.
    const child = await (await sandboxes.get(name)).spawn("cat", { args: ["pids"] });
    expect((await new Response(child.stdout).text()).trim().split("\n")).toHaveLength(2);
  } finally {
    for (const child of servers) child.kill("SIGKILL");
    await sandboxes.remove(name);
  }
}, CASE_TIMEOUT_MS);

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
    await rm(root, { recursive: true, force: true });
  }
}, CASE_TIMEOUT_MS);
