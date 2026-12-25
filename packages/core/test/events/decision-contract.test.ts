import { expect, it } from "vitest";
import { PluginHost } from "../../src/plugins/host.js";
import type { AnyEvent } from "../../src/events/definition.js";
import { DECISION_VALUES } from "../../src/events/decision.js";
import { hookKinds } from "../../src/events/type.js";

it.each([
  ["stream.before", "retry"],
  ["tool.before", "select"],
  ["turn.decision", "retry"],
  ["model.select", "deny"],
  ["model.recover", "continue"],
  ["tool.before", "fail"],
] as const)(
  "rejects %s returning another boundary's decision %s",
  async (event, decision) => {
    const host = new PluginHost();
    let recorded = false;
    await host.attach({
      id: "invalid",
      setup(beavory) {
        beavory.hook(event, (() => ({ decision })) as any);
      },
    });
    try {
      await expect(
        host.dispatch(event, {} as any, {
          onDecision: async () => {
            recorded = true;
          },
        }),
      ).rejects.toMatchObject({ code: "InvalidHookResult" });
      expect(recorded).toBe(false);
    } finally {
      await host.dispose();
    }
  },
);

it.each([
  "fail",
  null,
  "allow",
  { decision: "allow", reason: false },
  { decision: "select", model: {} },
])("rejects malformed built-in decisions: %j", async (value) => {
  const host = new PluginHost();
  const event: AnyEvent = "model.select";
  await host.attach({
    id: "invalid",
    setup(beavory) {
      beavory.hook(event, (() => value) as any);
    },
  });
  try {
    await expect(host.dispatch(event, {} as any)).rejects.toMatchObject({
      code: "InvalidHookResult",
    });
  } finally {
    await host.dispose();
  }
});

it.each([
  ["model.select", { decision: "select", model: { providerId: "p", modelId: "m" } }],
  ["turn.decision", { decision: "continue" }],
] as const)("keeps an earlier %s choice when a later handler only allows", async (event, choice) => {
  const host = new PluginHost();
  await host.attach({
    id: "choices",
    setup(beavory) {
      beavory.hook(event, (() => choice) as any);
      beavory.hook(event, (() => ({ decision: "allow" })) as any);
    },
  });
  try {
    await expect(host.dispatch(event, {} as any)).resolves.toEqual(choice);
  } finally {
    await host.dispose();
  }
});

it("stops consulting decision handlers after a terminal decision", async () => {
  const host = new PluginHost();
  let consulted = false;
  await host.attach({
    id: "policy",
    setup(beavory) {
      beavory.hook("tool.before", () => ({ decision: "deny", reason: "no" }));
      beavory.hook("tool.before", () => { consulted = true; });
    },
  });
  try {
    await expect(host.dispatch("tool.before", {} as any)).resolves.toEqual({ decision: "deny", reason: "no" });
    expect(consulted).toBe(false);
  } finally {
    await host.dispose();
  }
});

it("declares accepted values for exactly the built-in decision events", () => {
  const decisions = Object.entries(hookKinds).filter(([, kind]) => kind === "decision").map(([name]) => name);
  expect(Object.keys(DECISION_VALUES).toSorted()).toEqual(decisions.toSorted());
});
