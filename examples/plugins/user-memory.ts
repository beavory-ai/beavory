import { buildInstruction, context, createTool, defineRecord, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const PLUGIN_ID = "user-memory";
const MEMORY_ORDER = 500;
const MAX_NOTES = 50;
const MAX_NOTE_LENGTH = 300;

const userContext = z.object({ userId: z.string().min(1) });
const note = defineRecord({ namespace: `${PLUGIN_ID}:notes`, schema: z.object({ text: z.string() }) });

export class UserMemoryPlugin implements Plugin {
  readonly id = PLUGIN_ID;

  setup(beavory: PluginContext): void {
    const { records } = beavory.storage;
    records.define(note);
    const notesOf = async (userId: string) =>
      (await records.list(note, { scope: { userId }, limit: MAX_NOTES })).items.map(item => item.data.text);

    beavory.tools.register(createTool({
      name: "remember",
      description: "Save one lasting fact about the user, such as a preference. Do not save secrets.",
      inputSchema: z.object({ fact: z.string().min(1).max(MAX_NOTE_LENGTH) }),
      contextSchema: userContext,
      exclusive: true, // two calls in one turn would both see room for the last note
      execute: async ({ fact }, { context: { userId } }) => {
        const notes = await notesOf(userId);
        if (notes.includes(fact)) return "Already saved.";
        if (notes.length >= MAX_NOTES) return "Memory is full. Nothing was saved.";
        await records.append(note, { scope: { userId }, data: { text: fact } });
        return "Saved.";
      },
    }));

    beavory.hook(context.prepare, async (event, execution) => {
      const notes = await notesOf(userContext.parse(execution.context).userId);
      if (!notes.length) return;
      return {
        ...event.payload,
        instructions: buildInstruction([
          ...event.payload.instructions.sections,
          {
            id: PLUGIN_ID,
            order: MEMORY_ORDER,
            content: ["What you know about this user:", ...notes.map(text => `- ${text}`)].join("\n"),
          },
        ]),
      };
    });
  }
}
