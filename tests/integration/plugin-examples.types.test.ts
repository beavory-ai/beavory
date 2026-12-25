import { expectTypeOf, test } from "vitest";
import { Agent, Controller, createTool, type ModelRef } from "@beavory/core";
import { z } from "zod";
import { ToolApprovalPlugin } from "../../examples/plugins/tool-approval.js";

// Nothing here runs: it compiles the ToolApprovalPlugin usage the plugin guide documents, against a typed Agent.
const model: ModelRef = { providerId: "p", modelId: "m" };
const send_email = createTool({ name: "send_email", description: "Send email", inputSchema: z.object({ to: z.string() }), execute: () => "sent" });

test("a typed Agent answers ToolApprovalPlugin's interrupt", () => {
  void (async (approved: boolean) => {
    const agent = new Agent({ id: "mail", model, tools: { send_email } });
    const session = await new Controller({ id: "app", agent, plugins: [new ToolApprovalPlugin(["send_email"])] }).createSession();
    const { interrupt } = await agent.generate("Send an email");
    // Other files of this test program declare interruptions too; an application with only this plugin needs no check.
    if (interrupt?.definitionId !== "tool-approval:confirm") return;
    expectTypeOf(interrupt.kind).toEqualTypeOf<"decision">();
    expectTypeOf(interrupt.payload).toEqualTypeOf<{ toolName: string; arguments: Record<string, z.core.util.JSONType> } | null>();
    await agent.generate({ resume: { interrupt, value: { approved } } });
    await session.resume({ interrupt, value: { approved } });
    // @ts-expect-error the answer is exactly { approved: boolean }
    await session.resume({ interrupt, value: { approved: "yes" } });
  });
});
