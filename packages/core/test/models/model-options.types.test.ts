import { expectTypeOf, it } from "vitest";
import {
  Agent,
  type Controller,
  type JsonObject,
  type ModelAdapter,
  type ModelChunk,
  type ModelOptionsFor,
  type ModelRequest,
} from "@beavory/core";

interface AcmeOptions {
  temperature: number;
  mode: "fast" | "deep";
}
declare module "@beavory/core" {
  interface ModelOptionsMap {
    acme: AcmeOptions;
  }
}

class TunedModel implements ModelAdapter {
  readonly ref = { providerId: "tuned", modelId: "test" };
  readonly options: { top_k?: number } = {};
  validate(_request: ModelRequest) { }
  async *stream(): AsyncIterable<ModelChunk> { }
}

it("types model options by the selected provider", () => {
  expectTypeOf<ModelOptionsFor<"acme/large">>().toEqualTypeOf<Partial<AcmeOptions>>();
  expectTypeOf<ModelOptionsFor<{ providerId: "acme"; modelId: string }>>().toEqualTypeOf<Partial<AcmeOptions>>();
  expectTypeOf<ModelOptionsFor<TunedModel>>().toEqualTypeOf<Partial<{ top_k?: number }>>();
  expectTypeOf<ModelOptionsFor<"unknown/model">>().toEqualTypeOf<JsonObject>();
  expectTypeOf<ModelOptionsFor<"bare">>().toEqualTypeOf<JsonObject>();
  expectTypeOf<ModelOptionsFor<string>>().toEqualTypeOf<JsonObject>();
});

it("checks call and switch options against the selection", () => {
  const agent = new Agent({ id: "typed", model: new TunedModel() });
  if (false) {
    agent.generate("hi", { model: "acme/large", modelOptions: { mode: "deep" } });
    // @ts-expect-error a declared provider's options reject an unknown key
    agent.generate("hi", { model: "acme/large", modelOptions: { top_k: 1 } });
    // No model: the Agent model's options apply.
    agent.stream("hi", { modelOptions: { top_k: 1 } });
    // @ts-expect-error the Agent model's options reject another provider's keys
    agent.stream("hi", { modelOptions: { mode: "deep" } });
    // A bare id names no provider in its type, so its options are JSON.
    agent.stream("hi", { model: "other-id", modelOptions: { mode: "deep" } });
    agent.stream("hi", { model: "unknown/model", modelOptions: { anything: 1 } });
    const switchModel = (controller: Controller<typeof agent>) => async () => {
      const session = await controller.createSession({ model: "acme/large" });
      await session.model.switch("acme/large", { temperature: 0.2 });
      // @ts-expect-error a declared provider's options reject a wrong value type
      await session.model.switch("acme/large", { mode: "slow" });
      await session.model.switch(new TunedModel(), { top_k: 2 });
      await session.model.switch("unknown/model", { anything: true });
    };
    void switchModel;
  }
});
