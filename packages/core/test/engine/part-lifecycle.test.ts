import { expect, it } from "vitest";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { buildInstruction } from "../../src/instructions/instruction.js";
import { AssistantMessage } from "../../src/messages/message.js";
import { start, delta } from "../part-fixture.js";

it("publishes interrupted helper parts on early return while keeping auxiliary drafts out of UI", async () => {
  const h = await MockRuntime.create({
    modelScripts: [
      { text: "public" },
      { chunks: [start("helper"), delta("helper", "private")] },
    ],
    plugins: [
      {
        id: "helper",
        setup(beavory) {
          beavory.hook("turn.decision", async (_event, ctx) => {
            for await (const chunk of ctx.models.stream({
              model: { providerId: "mock", modelId: "test" },
              instructions: buildInstruction([]),
              messages: [],
              tools: [],
            }))
              if (chunk.type === "text.delta") break;
          });
        },
      },
    ],
  });
  try {
    const stream = h.agent.stream("go");
    const events = await h.collect(stream);
    expect(
      events.find(
        (event) =>
          event.type === "text.end" && event.payload.purpose === "auxiliary",
      )!.payload,
    ).toMatchObject({
      messageId: "helper",
      status: "interrupted",
      text: "private",
    });
    expect(
      (await h.records(stream.id!)).attempts.find(
        (record) => record.purpose === "auxiliary",
      )!.status,
    ).toBe("interrupted");
    const snapshots = events
      .filter((event) => event.type === "state.changed")
      .map((event) => event.payload.state);
    expect(JSON.stringify(snapshots)).not.toContain("private");
    expect(snapshots.at(-1)!.status).toBe("completed");
  } finally {
    await h.dispose();
  }
});
it("marks failed primary drafts before model.error and keeps UI status out of checkpoints", async () => {
  const h = await MockRuntime.create({
    modelScripts: [
      {
        chunks: [start("failed"), delta("failed", "partial")],
        error: Error("network"),
      },
    ],
  });
  try {
    const stream = h.agent.stream("go");
    const events = await h.collect(stream);
    expect(events.findIndex((event) => event.type === "text.end")).toBeLessThan(
      events.findIndex((event) => event.type === "model.error"),
    );
    const state = events
      .filter((event) => event.type === "state.changed")
      .at(-1)!.payload.state;
    expect(state.currentMessage!.content[0]).toMatchObject({
      status: "interrupted",
      text: "partial",
    });
    const checkpoint = await h.queries.snapshot(stream.threadId!);
    expect(
      checkpoint!.state.messages.some((message) => message.id === "failed"),
    ).toBe(false);
  } finally {
    await h.dispose();
  }
});
it("cancels at the shared chunk boundary even when an adapter does not inspect the abort signal", async () => {
  let active: import("../../src/agent.js").Stream;
  const h = await MockRuntime.create({
    modelScripts: [{ text: "answer" }],
    plugins: [
      {
        id: "cancel-part",
        setup(beavory) {
          beavory.hook("text.delta", () => active.abort("stop"));
        },
      },
    ],
  });
  try {
    active = h.agent.stream("go");
    const events = await h.collect(active);
    expect((await h.records(active.id!)).attempts[0]!.status).toBe("cancelled");
    expect(
      events.find((event) => event.type === "text.end")!.payload,
    ).toMatchObject({ status: "interrupted" });
  } finally {
    await h.dispose();
  }
});
it("rejects a tool call start without its tool name", async () => {
  const time = "2026-10-26T00:00:00.000Z";
  const identity = { messageId: "bad", partId: "call", partIndex: 0 };
  // Interrupted with the same missing name: only the start rule can reject this stream.
  const chunks = [
    { type: "tool.call.start", ...identity, startedAt: time, boundary: "observed", toolCallId: "call-1" },
    { type: "tool.call.end", ...identity, startedAt: time, endedAt: time, boundary: "observed", status: "interrupted", toolCallId: "call-1" },
  ] as unknown as import("../../src/models/contract.js").ModelChunk[];
  const h = await MockRuntime.create({
    modelScripts: [
      { chunks, response: { message: new AssistantMessage("done", { id: "bad" }) } },
    ],
  });
  try {
    const events = await h.collect(h.agent.stream("go"));
    expect(
      events.find((event) => event.type === "model.error")!.payload.error,
    ).toMatchObject({ code: "InvalidModelStream" });
  } finally {
    await h.dispose();
  }
});
