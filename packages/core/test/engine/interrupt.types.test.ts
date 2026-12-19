import { text } from "../../src/events/type.js";
import { message as messageHooks } from "../../src/events/type.js";
import { z } from "zod";
import { expectTypeOf, it } from "vitest";

import type { PluginContext } from "../../src/plugins/context.js";
import { defineInterruption } from "../../src/engine/interrupt.js";
it("types an interruption's response and payload from its schemas", () => {
  const check = (tessar: PluginContext) => {
    const approval = defineInterruption({
      id: "approval",
      version: 1,
      responseSchema: z.object({ ok: z.boolean() }),
      payloadSchema: z.object({ question: z.string() }),
      resolve: (response, payload) => {
        const ok: boolean = response.ok;
        const question: string = payload.question;
        // @ts-expect-error ok is a boolean, not a string
        const text: string = response.ok;
        void [ok, question, text];
        return { decision: "allow" as const };
      },
    });
    tessar.hook("tool.before", (_event, context) => {
      if (false) {
        // @ts-expect-error The payload must satisfy payloadSchema
        context.suspend(approval, { question: 1 });
      }
      return context.suspend(approval, { question: "allow?" });
    });
  };
  void check;
});
it("does not offer suspend on notification hooks", () => {
  const check = (tessar: PluginContext) => {
    const retry = defineInterruption({ id: "retry", version: 1, responseSchema: z.unknown(), resolve: () => ({ decision: "retry" as const }) });
    if (false) {
      // @ts-expect-error Tool policy cannot select a model
      tessar.hook("tool.before", () => ({ decision: "select", model: { providerId: "p", modelId: "m" } }));
      // @ts-expect-error Model selection cannot request a retry
      tessar.hook("model.select", () => ({ decision: "retry" }));
      // @ts-expect-error Turn decisions cannot fail an unrelated operation
      tessar.hook("turn.decision", () => ({ decision: "fail" }));
    }
    tessar.hook("tool.before", (_event, context) => {
      if (false) {
        // @ts-expect-error A tool approval cannot resolve to a model retry
        context.suspend(retry, {});
        // @ts-expect-error Checkpoint serialization is internal
        context.state.snapshots();
        // @ts-expect-error Changing the owner does not expose serialization
        context.state.withOwner({ type: "turn", id: "turn" }).snapshots();
      }
    });
    tessar.hook("model.recover", (_event, context) => context.suspend(retry));
    tessar.hook(text.delta, (_event, context) => {
      // @ts-expect-error notifications cannot suspend the engine
      context.suspend({}, {});
    });
  };
  void check;
});
it("keeps the schema types an InterruptionMap entry is read with", () => {
  const approval = defineInterruption({
    id: "approval",
    version: 1,
    responseSchema: z.object({ ok: z.boolean() }),
    payloadSchema: z.object({ question: z.string() }),
    resolve: () => ({ decision: "allow" as const }),
  });
  expectTypeOf<z.output<typeof approval.responseSchema>>().toEqualTypeOf<{ ok: boolean }>();
  expectTypeOf<z.output<NonNullable<typeof approval.payloadSchema>>>().toEqualTypeOf<{ question: string }>();
  const bare = defineInterruption({ id: "bare", version: 1, responseSchema: z.string(), resolve: () => ({ decision: "allow" as const }) });
  expectTypeOf(bare.payloadSchema).toEqualTypeOf<undefined>();
});
