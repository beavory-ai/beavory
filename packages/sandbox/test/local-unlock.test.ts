import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalSandbox } from "../src/index.js";

// Lets the test swap a directory for a link at the moment the sandbox inspects it, as a racing command could.
const hook = vi.hoisted(() => ({ beforeLstat: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((path: string, ...rest: []) => {
      hook.beforeLstat?.(String(path));
      return actual.lstatSync(path, ...rest);
    }) as typeof actual.lstatSync,
  };
});

const SUPPORTED = process.platform === "darwin" || (process.platform === "linux"
  && spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"]).status === 0);
const HOST_MODE = 0o500;
const cleanups: (() => void)[] = [];

afterEach(() => {
  hook.beforeLstat = undefined;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

it.runIf(SUPPORTED)("never changes host directories that commands link from a locked temporary directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "beavory-unlock-root-"));
  const host = mkdtempSync(join(tmpdir(), "beavory-unlock-host-"));
  chmodSync(host, HOST_MODE);
  cleanups.push(() => {
    chmodSync(host, 0o700);
    rmSync(host, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const sandbox = new LocalSandbox({ root });
  const marker = `beavory-unlock-${process.pid}`;
  const command = `cd "\${TMPDIR:-/tmp}" && touch ${marker} && mkdir -p locked/victim && ln -s "${host}" locked/link && chmod 000 locked`;
  const child = await sandbox.spawn("/bin/sh", { args: ["-c", command] });
  await child.stdin.close();
  expect((await child.exited).exitCode).toBe(0);
  const owner = readdirSync(tmpdir()).map((entry) => join(tmpdir(), entry)).find((path) => existsSync(join(path, marker)))!;
  const victim = join(owner, "locked", "victim");
  hook.beforeLstat = (path) => {
    if (path !== victim) return;
    hook.beforeLstat = undefined;
    rmSync(victim, { recursive: true });
    symlinkSync(host, victim);
  };
  await sandbox.close().catch(() => undefined);
  expect(statSync(host).mode & 0o777).toBe(HOST_MODE);
  expect(existsSync(owner)).toBe(false);
});
