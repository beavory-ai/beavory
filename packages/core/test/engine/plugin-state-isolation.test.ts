import { expect, it } from "vitest";
import { z } from "zod";
import { AgentHarness } from "../../src/testing/harness.js";
import { HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import type { PluginStateDefinition } from "../../src/state/plugin-state.js";
import type { TessarError } from "../../src/errors.js";

const model = { providerId: "scripted", modelId: "test" };
const counterSchema = z.object({ count: z.number() });

it("lets a plugin's hooks use only the state definitions that plugin registered", async () => {
  let owned!: PluginStateDefinition<typeof counterSchema>;
  const outcomes: Record<string, unknown> = {};
  const attempt = (name: string, run: () => unknown) => {
    try {
      outcomes[name] = run();
    } catch (error) {
      outcomes[name] = (error as TessarError).code;
    }
  };
  const harness = await AgentHarness.create({
    modelScripts: [{ text: "done" }],
    plugins: [
      {
        id: "owner",
        setup(tessar) {
          owned = tessar.state.define({ namespace: "counter", version: 1, schema: counterSchema, initial: { count: 0 } });
          tessar.hook("context.prepare", (event, context) => {
            attempt("owner", () => context.state.get(owned));
            return event.payload;
          });
        },
      },
      {
        id: "intruder",
        setup(tessar) {
          tessar.hook("turn.start", (_event, context) => {
            attempt("turn.start", () => context.state.get(owned));
            attempt("withOwner", () =>
              context.state.withOwner({ type: "thread", id: "x" }).get(owned),
            );
          });
          tessar.hook("context.prepare", (event, context) => {
            attempt("update", () => context.state.update(owned, { count: 9 }));
            return event.payload;
          });
        },
      },
    ],
  });
  try {
    const thread = await harness.createThread();
    await harness.collect(
      harness.admit({
        kind: "input",
        threadId: thread.id,
        input: [MessageCodec.encode(new HumanMessage("ask"))],
        model,
      }),
    );
    expect(outcomes).toEqual({
      owner: { count: 0 },
      "turn.start": "RegistrationConflict",
      withOwner: "RegistrationConflict",
      update: "RegistrationConflict",
    });
  } finally {
    await harness.dispose();
  }
});
