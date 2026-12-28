import { Agent, Controller, type JsonObject } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";

// The first use of a Docker builds the sandbox's image.
const CASE_TIMEOUT_MS = 600_000;
const REACHABLE = await new DockerSandbox({ name: "beavory reachable" }).stop().then(() => true, () => false);

/** Runs an agent whose model makes these calls, and returns what each tool answered. */
async function run(sandbox: DockerSandbox, calls: [name: string, input: JsonObject][]) {
  const model = new MockModel([...calls.map(([name, input]) => ({ toolCalls: [{ name, input }] })), { text: "done" }]);
  const agent = new Agent({ id: "computer", model });
  const controller = new Controller({ id: "computer", agent, plugins: [new WorkspacePlugin({ sandbox })] });
  try {
    await controller.initialize();
    const result = await agent.generate("Go");
    expect(result.status).toBe("completed");
    return result.messages.flatMap((message) => message.role === "tool" ? [message.content[0] as { text?: string; data?: unknown }] : []);
  } finally {
    await controller.dispose();
  }
}

it.runIf(REACHABLE)("an agent works on the files of a named sandbox, and a later one finds them", async () => {
  const name = `workspace ${randomUUID()}`;
  const command = (text: string): [string, JsonObject] => ["exec_command", { command: text, reason: "Test" }];
  const patch = (...lines: string[]): [string, JsonObject] => ["apply_patch", { patch: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") }];
  const output = (stdout: string) => ({ stdout, stderr: "", exitCode: 0, truncated: false });
  try {
    const first = new DockerSandbox({ name });
    const results = await run(first, [
      patch("*** Add File: app/total.py", "+print(1 + 2)"),
      command("chmod 755 app/total.py && ln -s /etc outside && ln -s app/total.py alias && python app/total.py"),
      ["edit_file", { path: "app/total.py", edits: [{ oldText: "1 + 2", newText: "1 + 20" }] }],
      patch("*** Update File: app/total.py", "@@", "-print(1 + 20)", "+print(1 + 200)", "*** Add File: app/deep/note.md", "+é"),
      command("python app/total.py; stat -c %a app/total.py; cat app/deep/note.md; ls -A app"),
      ["read_file", { path: "/home/user/app/total.py" }],
      ["read_file", { path: "outside/passwd" }],
      ["read_file", { path: "alias" }],
      ["read_file", { path: "missing/../app/total.py" }],
      patch("*** Add File: app/total.py", "+x"),
    ]);
    await first.close();
    expect(results.map(({ data, text }) => data ?? text)).toEqual([
      { paths: ["app/total.py"] },
      output("3\n"),
      "Edited app/total.py",
      { paths: ["app/total.py", "app/deep/note.md"] },
      output("201\n755\né\ndeep\ntotal.py\n"),
      { text: "print(1 + 200)\n", nextLine: null },
      "Tool failed: Path is outside the workspace: outside/passwd",
      "Tool failed: Expected an existing regular file: alias",
      "Tool failed: Missing workspace component",
      "Tool failed: File already exists: app/total.py",
    ]);
    const second = new DockerSandbox({ name });
    expect((await run(second, [["read_file", { path: "app/deep/note.md" }]]))[0]!.data).toEqual({ text: "é\n", nextLine: null });
    await second.close();
  } finally {
    await new DockerSandbox({ name }).remove();
  }
}, CASE_TIMEOUT_MS);
