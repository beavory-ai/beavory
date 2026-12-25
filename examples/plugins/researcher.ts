import { createTool, type Agent, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

export class ResearcherPlugin implements Plugin {
  readonly id = "researcher";
  private readonly researcher: Agent;

  constructor(researcher: Agent) {
    this.researcher = researcher;
  }

  setup(beavory: PluginContext): void {
    beavory.agent.register(this.researcher);

    beavory.tools.register(createTool({
      name: "research",
      description: "Ask a researcher to look into one question. Give it all the facts it needs.",
      inputSchema: z.object({ question: z.string() }),
      execute: async ({ question }, { signal }) => {
        const result = await this.researcher.generate(question, { signal });
        if (result.status !== "completed") throw new Error(`The research ${result.status}.`);
        return result.messages
          .flatMap(message => message.role === "assistant" ? message.content : [])
          .flatMap(part => part.type === "text" ? [part.text] : [])
          .join("");
      },
    }));
  }
}
