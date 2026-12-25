import { expect, test, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, AssistantMessage, Controller, MessageCodec, stream, type MessageData, type PluginContext } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { createTool } from "@beavory/core/tool";
import { MockRuntime } from "../../packages/core/src/testing/mock-runtime.js";
import { z } from "zod";
import { EnvironmentContextPlugin } from "../../examples/plugins/environment-context.js";
import { AuditLogPlugin } from "../../examples/plugins/audit-log.js";
import { ReceiptPlugin } from "../../examples/plugins/receipts.js";
import { ResearcherPlugin } from "../../examples/plugins/researcher.js";
import { CallbackPolicyPlugin, ShopHoursPlugin } from "../../examples/plugins/shop-hours.js";
import { ToolApprovalPlugin } from "../../examples/plugins/tool-approval.js";
import { ToolLimitPlugin } from "../../examples/plugins/tool-limit.js";
import { UserMemoryPlugin } from "../../examples/plugins/user-memory.js";

test("environment context preserves instructions and refreshes time for each prepared request", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-10T00:00:00Z"));
  let h: MockRuntime | undefined;
  try {
    h = await MockRuntime.create({
      instructions: "Keep the original instruction.",
      plugins: [new EnvironmentContextPlugin()],
      modelScripts: [{ text: "First" }, { text: "Second" }],
    });
    await h.agent.generate("What environment are you running in?");
    const sections = h.provider.calls[0]!.instructions.sections;
    expect(sections).toContainEqual(expect.objectContaining({ content: "Keep the original instruction." }));
    const environment = sections.find(section => section.id === "environment-context")!.content;
    expect(environment).toContain("2026-11-10T00:00:00.000Z");
    expect(environment).toContain(process.platform);
    expect(environment).toContain(process.version);
    expect(environment).toContain(process.cwd());
    expect(environment).toMatch(/Time zone: \S+/);
    expect(environment).toMatch(/^<environment-context>\n[\s\S]*\n<\/environment-context>$/);
    vi.setSystemTime(new Date("2026-11-10T01:00:00Z"));
    await h.agent.generate("What time is it now?");
    const refreshed = h.provider.calls[1]!.instructions.sections.filter(section => section.id === "environment-context");
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]!.content).toContain("2026-11-10T01:00:00.000Z");
    expect(environment).not.toContain("2026-11-10T01:00:00.000Z");
  } finally { await h?.dispose(); vi.useRealTimers(); }
});

test.each([true, false])("sensitive tool waits for a validated human decision (approved=%s)", async approved => {
  const send = vi.fn(() => "sent");
  const h = await MockRuntime.create({
    plugins: [new ToolApprovalPlugin(["send_email"])],
    tools: { send_email: createTool({ name: "send_email", description: "Send email", inputSchema: z.object({ to: z.string() }), execute: send }) },
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolName: "send_email", toolCallId: "send-1", arguments: { to: "person@example.test" } },
        ]))
      }
    }, { text: "Handled." }],
  });
  try {
    const pending = await h.agent.generate("Send an email");
    expect(pending.status).toBe("suspended");
    expect(pending.interrupt!.payload).toMatchObject({ toolName: "send_email", arguments: { to: "person@example.test" } });
    expect(send).not.toHaveBeenCalled();
    const interrupt = pending.interrupt!;
    await expect(h.collect(h.agent.stream({ resume: { interrupt, value: { approved: "yes" } } }))).rejects.toMatchObject({ code: "InvalidData" });
    expect(send).not.toHaveBeenCalled();
    await h.collect(h.agent.stream({ resume: { interrupt, value: { approved } } }));
    expect(send).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(h.provider.calls).toHaveLength(2);
  } finally { await h.dispose(); }
});

const lookup = () => createTool({ name: "web_search", description: "Search", inputSchema: z.object({ q: z.string() }), execute: ({ q }) => `results for ${q}` });

test("ToolLimitPlugin stops a tool at its limit within one answer and starts again in the next", async () => {
  const search = (q: string) => ({ toolCalls: [{ name: "web_search", input: { q } }] });
  const model = new MockModel([search("a"), search("b"), search("c"), { text: "Done." }, search("d"), { text: "Done." }]);
  const agent = new Agent({ id: "limited", model, tools: { web_search: lookup() } });
  const controller = new Controller({ id: "limited", agent, plugins: [new ToolLimitPlugin({ web_search: 2 })] });
  const results = (messages: readonly MessageData[]) => messages.filter(message => message.role === "tool").map(message => JSON.stringify(message.content));
  try {
    await controller.initialize();
    const session = await controller.createSession({ threadId: "t" });
    const answers: MessageData[][] = [];
    const answered = (count: number) => vi.waitFor(() => expect(answers).toHaveLength(count));
    session.subscribe(event => { if (event.type === stream.end) answers.push([...event.payload.messages]); });
    await session.followUp("Research this.");
    await answered(1);
    await session.followUp("And this.");
    await answered(2);
    const first = results(answers[0]!);
    expect(first).toHaveLength(3);
    expect(first[1]).toContain("results for b");
    expect(first[2]).toContain("web_search can run 2 times per answer");
    expect(results(answers[1]!)[0]).toContain("results for d");
  } finally { await controller.dispose(); }
});

test("AuditLogPlugin writes one line per finished call and closes its file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-audit-"));
  const path = join(directory, "tools.jsonl");
  const model = new MockModel([{ toolCalls: [{ name: "web_search", input: { q: "a" } }, { name: "fail", input: {} }] }, { text: "Done." }]);
  const fail = createTool({ name: "fail", description: "Fail", inputSchema: z.object({}), execute: (): string => { throw new Error("offline"); } });
  const agent = new Agent({ id: "audited", model, tools: { web_search: lookup(), fail } });
  const controller = new Controller({ id: "audited", agent, plugins: [new AuditLogPlugin(path)] });
  try {
    await controller.initialize();
    await agent.generate("Go.", { scope: { userId: "u1" } });
  } finally { await controller.dispose(); }
  const lines = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(lines).toMatchObject([
    { toolName: "web_search", status: "succeeded", scope: { userId: "u1" }, error: null },
    { toolName: "fail", status: "failed", scope: { userId: "u1" }, error: expect.stringContaining("offline") },
  ]);
  expect(lines[0].durationMs).toBeGreaterThanOrEqual(0);
  await rm(directory, { recursive: true }); // fails on Windows while the file is open
});

test("AuditLogPlugin fails at startup when its file cannot be opened", async () => {
  const agent = new Agent({ id: "audited", model: new MockModel([]) });
  const controller = new Controller({ id: "audited", agent, plugins: [new AuditLogPlugin(join(tmpdir(), "missing-directory", "x", "tools.jsonl"))] });
  await expect(controller.initialize()).rejects.toThrow();
  await controller.dispose();
});

test("UserMemoryPlugin remembers across conversations, per user", async () => {
  const model = new MockModel([
    { toolCalls: [{ name: "remember", input: { fact: "Vegetarian" } }, { name: "remember", input: { fact: "Vegetarian" } }] },
    { text: "Noted." }, { text: "Hi Ana." }, { text: "Hi Ben." },
  ]);
  const agent = new Agent({ id: "memory", model, instructions: "Be kind." });
  const controller = new Controller({ id: "memory", agent, plugins: [new UserMemoryPlugin()] });
  const sections = (call: number) => model.calls[call]!.instructions.sections.map(section => section.content);
  try {
    await controller.initialize();
    const saved = await agent.generate("I am vegetarian.", { context: { userId: "ana" } });
    expect(saved.messages.filter(message => message.role === "tool").map(message => JSON.stringify(message.content)))
      .toEqual([expect.stringContaining("Saved."), expect.stringContaining("Already saved.")]);
    await agent.generate("Suggest dinner.", { context: { userId: "ana" } });
    expect(sections(2)).toEqual(["Be kind.", "What you know about this user:\n- Vegetarian"]);
    await agent.generate("Suggest dinner.", { context: { userId: "ben" } });
    expect(sections(3)).toEqual(["Be kind."]);
    await expect(agent.generate("Hello.")).rejects.toMatchObject({ code: "InvalidData" });
  } finally { await controller.dispose(); }
});

test("ReceiptPlugin sends each receipt once and announces it", async () => {
  const call = { toolCalls: [{ name: "send_receipt", input: { orderId: "42", email: "ana@example.test" } }] };
  const mail = { send: vi.fn(async () => ({ id: "r-1" })), find: vi.fn(async () => null) };
  const announced = vi.fn();
  const agent = new Agent({ id: "receipts", model: new MockModel([call, call, { text: "Sent." }]) });
  const listener = { id: "listener", setup: (beavory: PluginContext) => void beavory.hook("receipt.sent", event => announced(event.payload)) };
  const controller = new Controller({ id: "receipts", agent, plugins: [new ReceiptPlugin(mail), listener] });
  try {
    await controller.initialize();
    expect((await agent.generate("Send the receipt.")).status).toBe("completed");
    expect(mail.send).toHaveBeenCalledExactlyOnceWith({ orderId: "42", email: "ana@example.test", idempotencyKey: "receipt:42" });
    expect(announced.mock.calls).toEqual([[{ orderId: "42", receiptId: "r-1" }], [{ orderId: "42", receiptId: "r-1" }]]);
  } finally { await controller.dispose(); }
});

test("ResearcherPlugin answers through its own Agent", async () => {
  const researcher = new Agent({ id: "researcher", model: new MockModel([{ text: "It is blue." }]) });
  const agent = new Agent({ id: "main", model: new MockModel([{ toolCalls: [{ name: "research", input: { question: "Why?" } }] }, { text: "Done." }]) });
  const controller = new Controller({ id: "main", agent, plugins: [new ResearcherPlugin(researcher)] });
  try {
    await controller.initialize();
    const { messages } = await agent.generate("Find out.");
    expect(messages.find(message => message.role === "tool")!.content).toEqual([{ type: "text", text: "It is blue." }]);
  } finally { await controller.dispose(); }
});

test.each([true, false])("CallbackPolicyPlugin reads the shared opening hours (open=%s)", async open => {
  const book = vi.fn(() => "Booked.");
  const book_callback = createTool({ name: "book_callback", description: "Book", inputSchema: z.object({}), execute: book });
  const agent = new Agent({ id: "shop", model: new MockModel([{ toolCalls: [{ name: "book_callback", input: {} }] }, { text: "Done." }]), tools: { book_callback } });
  const controller = new Controller({ id: "shop", agent, plugins: [new CallbackPolicyPlugin(), new ShopHoursPlugin({ isOpen: () => open })] });
  try {
    await controller.initialize();
    await agent.generate("Call me.");
    expect(book).toHaveBeenCalledTimes(open ? 1 : 0);
  } finally { await controller.dispose(); }
});

test("the plugin guide shows the source of every sample", async () => {
  const read = async (path: string) => (await readFile(new URL(path, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
  const pages = await Promise.all(["hooks", "suspend-and-resume", "state", "extend"].map(page => read(`../../examples/guide/plugins/plugins-and-hooks/${page}.md`)));
  for (const name of (await readdir(new URL("../../examples/plugins/", import.meta.url))).filter(file => file.endsWith(".ts")))
    expect(pages.join("\n"), name).toContain(await read(`../../examples/plugins/${name}`));
});
