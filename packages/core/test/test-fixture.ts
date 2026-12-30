import { Agent, Controller, type AgentStorage, type Plugin } from "../src/index.js";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
export const fixtureRef = { providerId: "mock", modelId: "test" };
export async function fixture(
  scripts: readonly MockModelScript[] = [{ text: "answer" }],
  plugins: readonly Plugin[] = [],
  storage?: AgentStorage,
) {
  const provider = new MockModel(scripts);
  // Plugins in these tests register tools and interruptions without ToolMap or InterruptionMap entries,
  // so they resume through the untyped Agent.
  const agent: Agent = new Agent({ id: "agent", model: fixtureRef });
  const controller = new Controller({
    id: "runtime",
    agent,
    plugins: [
      {
        id: "provider",
        setup(beavory) {
          beavory.models.register({
            id: "mock",
            create: (id) => provider.withModel(id),
          });
        },
      },
      ...plugins,
    ],
    storage,
  });
  await controller.initialize();
  return { provider, agent, controller };
}
