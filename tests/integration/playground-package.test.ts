import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const PACK_TIMEOUT_MS = 60_000;
/** `npx @beavory/cli` downloads this each time a version is new: raise it only for something developers use. */
const MAX_PACKED_BYTES = 2 * 1024 * 1024;

it("packs the playground into the CLI, small and without its build dependencies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-playground-pack-"));
  try {
    const { stdout } = await execute("pnpm", ["pack", "--config.ignore-scripts=true", "--json", "--pack-destination", directory],
      { cwd: resolve("packages/cli"), shell: process.platform === "win32" });
    const packed = JSON.parse(stdout) as { filename: string; files: { path: string }[] };
    const files = packed.files.map(file => file.path);
    expect(files).toEqual(expect.arrayContaining(["dist/playground/command.js", "dist/playground-page/index.html"]));
    expect(files.filter(file => file.startsWith("dist/playground-page/") && /\.map$|\.test\.|\/tests?\//.test(file))).toEqual([]);
    expect((await stat(resolve(directory, packed.filename))).size).toBeLessThan(MAX_PACKED_BYTES);
    const manifest = JSON.parse(await readFile("packages/cli/package.json", "utf8"));
    expect(Object.keys(manifest.dependencies)).toEqual(["@beavory/core"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, PACK_TIMEOUT_MS);
