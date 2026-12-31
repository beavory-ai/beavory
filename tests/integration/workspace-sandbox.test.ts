import { Agent, Controller, type JsonObject } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Engine } from "../../packages/sandbox/src/docker/engine.js";

// The first use of a Docker builds the sandbox's image.
const CASE_TIMEOUT_MS = 600_000, PING_TIMEOUT_MS = 2_000;
const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
// A Docker with Windows containers answers too, and cannot run the image.
const REACHABLE = await new Engine(SOCKET).send("GET", "/version", undefined, PING_TIMEOUT_MS).then(({ status, text }) => status === 200 && JSON.parse(text).Os === "linux", () => false);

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

it.runIf(REACHABLE)("one plugin serves many users at once, each in a sandbox of their own", async () => {
  const run = randomUUID();
  const users = ["ann", "bob"].map((user) => `${user} ${run}`);
  const command = (text: string) => ({ toolCalls: [{ name: "exec_command", input: { command: text, reason: "Test" } }] });
  const open = async (scripts: ConstructorParameters<typeof MockModel>[0]) => {
    const agent = new Agent({ id: "chat", model: new MockModel(scripts) });
    const plugin = new WorkspacePlugin({ sandbox: ({ scope }) => new DockerSandbox({ name: String(scope.userId) }) });
    const controller = new Controller({ id: "chat", agent, plugins: [plugin] });
    await controller.initialize();
    return controller;
  };
  const ask = async (controller: Controller, userId: string) => {
    const session = await controller.createSession({ scope: { userId } });
    await session.thread.create();
    const outcome = Promise.withResolvers<string | undefined>();
    let stdout: string | undefined;
    session.subscribe((event) => {
      if (event.type === "message.committed" && event.payload.message.role === "tool")
        stdout = (event.payload.message.content[0] as { data?: { stdout: string } }).data?.stdout;
      if (event.type === "stream.end") outcome.resolve(stdout);
    });
    await session.followUp("Go");
    return outcome.promise;
  };
  try {
    // Both models answer from one list, so every command suits either user.
    const write = command("echo $(hostname) > me; sleep 1; cat me; ls -A | wc -l");
    const first = await open([write, write, { text: "done" }, { text: "done" }]);
    const seen = await Promise.all(users.map((user) => ask(first, user)));
    await first.dispose();
    const hosts = seen.map((stdout) => stdout!.split("\n")[0]);
    expect(new Set(hosts).size).toBe(2);
    // Another server, later: the same user finds the same files.
    const second = await open([command("cat me"), { text: "done" }, command("cat me"), { text: "done" }]);
    expect(await ask(second, users[1]!)).toBe(`${hosts[1]}\n`);
    expect(await ask(second, users[0]!)).toBe(`${hosts[0]}\n`);
    await second.dispose();
  } finally {
    await Promise.all(users.map((name) => new DockerSandbox({ name }).remove()));
  }
}, CASE_TIMEOUT_MS);
