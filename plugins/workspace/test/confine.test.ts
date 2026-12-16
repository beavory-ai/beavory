import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolExecutionContext } from "@tessar/core/tool";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApplyPatch, createEditFile, createReadFile, WorkspacePlugin } from "../src/index.js";

const context = { signal: new AbortController().signal } as ToolExecutionContext;
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
let directory: string, root: string, outside: string;

beforeEach(async () => {
  directory = await mkdtemp(join(resolve(tmpdir()), "tessar-confine-"));
  root = join(directory, "root");
  outside = join(directory, "outside");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "secret.ts"), "secret");
  await symlink(outside, join(root, "link"), "junction");
  await writeFile(join(root, "src", "order.ts"), "before");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const escapes = () => ["../outside/secret.ts", join(outside, "secret.ts"), "link/secret.ts"];

it("confines read_file, edit_file and apply_patch to root, including through links", async () => {
  const read = createReadFile({ root, confine: true });
  const edit = createEditFile({ root, confine: true });
  const write = createApplyPatch({ root, confine: true });
  for (const path of escapes()) {
    await expect(read.execute({ path }, context)).rejects.toHaveProperty("code", "InvalidPath");
    await expect(edit.execute({ path, edits: [{ oldText: "secret", newText: "x" }] }, context))
      .rejects.toHaveProperty("code", "InvalidPath");
    await expect(write.execute({ patch: patch(`*** Add File: ${path.replace("secret", "new")}`, "+x") }, context))
      .rejects.toHaveProperty("code", "InvalidPath");
  }
  expect(await readFile(join(outside, "secret.ts"), "utf8")).toBe("secret");
});

it("still accepts absolute and parent paths that stay inside root", async () => {
  const read = createReadFile({ root, confine: true });
  for (const path of [join(root, "src", "order.ts"), "src/../src/order.ts"])
    expect((await read.execute({ path }, context)).content).toEqual([{ type: "data", data: { text: "before", nextLine: null } }]);
});

it("refuses to confine a workspace that can run commands", () => {
  expect(() => new WorkspacePlugin(root, { confine: true, tools: { exec_command: true } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => new WorkspacePlugin(root, { confine: true })).not.toThrow();
});

it("changes the plugin configuration identity only when confined", () => {
  const open = new WorkspacePlugin(root).configurationId;
  expect(new WorkspacePlugin(root, { confine: false }).configurationId).toBe(open);
  expect(new WorkspacePlugin(root, { confine: true }).configurationId).not.toBe(open);
});
