import { expect, test, vi } from "vitest";
import { AssistantMessage, MessageCodec } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { MockRuntime } from "../../packages/core/src/testing/mock-runtime.js";
import { z } from "zod";
import { EnvironmentContextPlugin } from "../../examples/plugins/environment-context.js";
import { ToolApprovalPlugin } from "../../examples/plugins/tool-approval.js";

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

