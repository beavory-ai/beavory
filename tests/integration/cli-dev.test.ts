import { expect, test } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

async function project() {
  const root = await mkdtemp(join(tmpdir(), "tessar-script-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(join(root, "src/message.ts"), `export const message = "one";\n`);
  await writeFile(join(root, "src/main.ts"), `import { message } from "./message.js";\nconsole.log("RUN " + message + " " + process.env.GREETING);\n`);
  await writeFile(join(root, ".env"), "GREETING=hi\n");
  return root;
}
function launch(root: string, args: string[] = []) {
  const child = spawn(process.execPath, [resolve("packages/cli/dist/bin.js"), "dev", ...args], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stdout = "", stderr = "";
  child.stdout!.on("data", value => { stdout += value; });
  child.stderr!.on("data", value => { stderr += value; });
  const exited = new Promise<number | null>((done, reject) => { child.once("error", reject); child.once("exit", done); });
  return {
    child, exited, output: () => ({ stdout, stderr }),
    async stop() { if (child.connected) { child.send("shutdown"); child.disconnect(); } return exited; },
  };
}
const count = (text: string, part: string) => text.split(part).length - 1;
async function remove(root: string) {
  if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw Error("Unsafe test cleanup");
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
const FINISHED = "Finished. Waiting for changes…";

test("tessar dev runs src/main.ts with .env and .js imports, then waits", async () => {
  const root = await project();
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("RUN one hi");
    await expect.poll(() => host.output().stdout, { timeout: 5000 }).toContain(FINISHED);
    expect(host.child.exitCode).toBeNull();
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar dev output stays readable: a Running line, no experimental warning, short syntax errors", async () => {
  const root = await project();
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain(FINISHED);
    expect(host.output().stdout.startsWith("Running src/main.ts\nRUN one hi\n")).toBe(true);
    await writeFile(join(root, "src/main.ts"), "console.log(\n");
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("Exited with code 1. Waiting for changes…");
    const { stdout, stderr } = host.output();
    expect(stdout).toContain("\nReloading (src/main.ts)");
    expect(stderr).not.toContain("ExperimentalWarning");
    expect(stderr).toContain("src/main.ts:1");
    expect(stderr).toContain("SyntaxError");
    expect(stderr).not.toContain("file://");
    expect(stderr).not.toContain("node:internal");
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar dev passes no extra arguments to the script", async () => {
  // The starter src/main.ts sends process.argv.slice(2) to the model as the prompt.
  const root = await project();
  await writeFile(join(root, "src/main.ts"), `console.log("ARGS " + JSON.stringify(process.argv.slice(2)) + " " + process.argv[1]!.endsWith("main.ts"));\n`);
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("ARGS [] true");
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar dev reruns once after several quick edits", async () => {
  const root = await project();
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain(FINISHED);
    for (let index = 1; index <= 5; index++) await writeFile(join(root, "src/message.ts"), `export const message = "${index}";\n`);
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("RUN 5 hi");
    await new Promise(done => setTimeout(done, 500));
    expect(count(host.output().stdout, "RUN ")).toBe(2);
    expect(count(host.output().stdout, "Reloading (src/message.ts)")).toBe(1);
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar dev waits after a syntax error and runs again once fixed", async () => {
  const root = await project();
  await writeFile(join(root, "src/main.ts"), "console.log(\n");
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("Exited with code 1. Waiting for changes…");
    expect(host.child.exitCode).toBeNull();
    await writeFile(join(root, "src/main.ts"), `console.log("RUN fixed");\n`);
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("RUN fixed");
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar dev runs a given file outside src/ and reruns when it or src/ changes", async () => {
  const root = await project();
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, "scripts/other.ts"), `import { message } from "../src/message.js";\nconsole.log("OTHER " + message);\n`);
  const host = launch(root, ["scripts/other.ts"]);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("OTHER one");
    await writeFile(join(root, "src/message.ts"), `export const message = "two";\n`);
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("OTHER two");
    await writeFile(join(root, "scripts/other.ts"), `console.log("CHANGED OTHER");\n`);
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain("CHANGED OTHER");
  } finally { await host.stop(); await remove(root); }
}, 20000);

test("tessar dev stops promptly while waiting", async () => {
  const root = await project();
  const host = launch(root);
  try {
    await expect.poll(() => host.output().stdout, { timeout: 10000 }).toContain(FINISHED);
    const started = Date.now();
    expect(await host.stop()).toBe(0);
    expect(Date.now() - started).toBeLessThan(2000);
  } finally { if (host.child.exitCode === null) await host.stop(); await remove(root); }
}, 20000);
