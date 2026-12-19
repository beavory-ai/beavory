import { Agent, Controller, type Plugin } from "../src/index.js";
import { ScriptedProvider, type ModelScript } from "@tessar/core/testing";
export const fixtureRef = { providerId: "scripted", modelId: "test" };
export async function fixture(
  scripts: readonly ModelScript[] = [{ text: "answer" }],
  plugins: readonly Plugin[] = [],
) {
  const provider = new ScriptedProvider(scripts);
  // Plugins in these tests register tools and interruptions without ToolMap or InterruptionMap entries,
  // so they resume through the untyped Agent.
  const agent: Agent = new Agent({ id: "agent", model: fixtureRef });
  const controller = new Controller({
    id: "runtime",
    agent,
    plugins: [
      {
        id: "provider",
        setup(tessar) {
          tessar.models.register({
            id: "scripted",
            create: (id) => provider.withModel(id),
          });
        },
      },
      ...plugins,
    ],
  });
  await controller.initialize();
  return { provider, agent, controller };
}
