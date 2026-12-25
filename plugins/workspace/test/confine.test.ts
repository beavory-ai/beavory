import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AssistantMessage, MessageCodec, type ToolMessage } from "@beavory/core";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import type { ToolExecutionContext } from "@beavory/core/tool";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApplyPatch, createEditFile, createReadFile, WorkspacePlugin } from "../src/index.js";

const context = { signal: new AbortController().signal } as ToolExecutionContext;
const message = (completion: unknown) => (completion as { message: ToolMessage }).message;
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
let directory: string, root: string, outside: string;

beforeEach(async () => {
  directory = await mkdtemp(join(resolve(tmpdir()), "beavory-confine-"));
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
    expect(message(await read.execute({ path }, context)).content).toEqual([{ type: "data", data: { text: "before", nextLine: null } }]);
});

it("confines each plugin tool on its own, so writes can stay in root while reads go outside", async () => {
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root, tools: { edit_file: { confine: true }, apply_patch: { confine: true }, exec_command: false } })],
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolCallId: "read", toolName: "read_file", arguments: { path: "../outside/secret.ts" } },
          { type: "tool-call", toolCallId: "edit", toolName: "edit_file", arguments: { path: "../outside/secret.ts", edits: [{ oldText: "secret", newText: "x" }] } },
        ]))
      }
    }, { text: "done" }],
  });
  try {
    const result = await harness.agent.generate("Read and edit outside");
    const tools = JSON.stringify(result.messages.filter(({ role }) => role === "tool").map(({ content }) => content));
    expect(tools).toContain("secret");
    expect(tools).toContain("Path is outside the workspace");
    expect(await readFile(join(outside, "secret.ts"), "utf8")).toBe("secret");
  } finally {
    await harness.dispose();
  }
});

it("refuses a confined tool beside an unsandboxed exec_command", () => {
  for (const name of ["read_file", "edit_file", "apply_patch"] as const)
    expect(() => new WorkspacePlugin({ root, tools: { [name]: { confine: true }, exec_command: true } }))
      .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => new WorkspacePlugin({ root, tools: { read_file: { confine: true }, exec_command: false } })).not.toThrow();
});

it("changes the plugin configuration identity only when a write tool is confined", () => {
  const open = new WorkspacePlugin({ root }).configurationId;
  const tools = { exec_command: false } as const;
  expect(new WorkspacePlugin({ root, tools: { ...tools, edit_file: { confine: false }, read_file: { confine: true } } }).configurationId).toBe(open);
  expect(new WorkspacePlugin({ root, tools: { ...tools, edit_file: { confine: true } } }).configurationId).not.toBe(open);
});

it("names the path the model asked for, not the resolved host path, when it is outside root", async () => {
  const read = createReadFile({ root, confine: true });
  for (const path of escapes())
    await expect(read.execute({ path }, context))
      .rejects.toHaveProperty("message", `Path is outside the workspace: ${path.replaceAll("\\", "/")}`);
});

it("resolves .. after a link as the platform does", async () => {
  await writeFile(join(directory, "marker.ts"), "outside");
  await writeFile(join(root, "marker.ts"), "inside");
  const content = async (confine: boolean) => message(await createReadFile({ root, confine }).execute({ path: "link/../marker.ts" }, context)).content;
  if (process.platform === "win32") {
    // Windows removes link/.. by name, before following the link.
    expect(await content(true)).toEqual([{ type: "data", data: { text: "inside", nextLine: null } }]);
  } else {
    // POSIX follows the link, so .. leaves for the target's parent.
    expect(await content(false)).toEqual([{ type: "data", data: { text: "outside", nextLine: null } }]);
    await expect(content(true)).rejects.toHaveProperty("code", "InvalidPath");
  }
});
