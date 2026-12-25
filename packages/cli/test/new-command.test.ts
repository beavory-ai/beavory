import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runNew } from "../src/commands/new.js";
import { defaultProjectOptions } from "../src/scaffolding/project-options.js";
import type { ScaffoldMetadata } from "../src/scaffolding/templates.js";

const failure = new Error("disk full");
vi.mock("../src/scaffolding/files.js", async (importOriginal) => {
  const files = await importOriginal<typeof import("../src/scaffolding/files.js")>();
  let writes = 0;
  return {
    ...files,
    writeProjectFile: async (...args: Parameters<typeof files.writeProjectFile>) => {
      if (++writes === 2) throw failure;
      return files.writeProjectFile(...args);
    },
  };
});

const metadata: ScaffoldMetadata = {
  coreVersion: "0.1.5", openaiVersion: "0.1.4", zodVersion: "^4.6.7",
  typescriptVersion: "7.0.2", nodeTypesVersion: "^24.0.0",
  hooks: { "context.prepare": "transformation", "tool.before": "decision" },
  backendVersions: { libsql: "0.1.0", postgresql: "0.1.0", mongodb: "0.1.0" },
  driverVersions: { libsql: "0.5.29", pg: "^8.16.3", mongodb: "^6.21.0", pgTypes: "^8.15.5" },
};
let cwd: string | undefined;
afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

it("removes a partly written project so the command can be rerun", async () => {
  cwd = await mkdtemp(join(tmpdir(), "beavory-new-"));
  await expect(runNew("demo", {
    cwd,
    metadata,
    print: () => { },
    chooseProject: async () => ({ ...defaultProjectOptions }),
  })).rejects.toBe(failure);
  expect(await readdir(cwd)).toEqual([]);
});
