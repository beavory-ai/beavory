import { OpenAIChat } from "@beavory/openai";
import { createAssistantAgent } from "./agents/assistant.js";

const apiKey = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL;
if (!apiKey || !model) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL in .env.");

const agent = createAssistantAgent(new OpenAIChat({ apiKey, model }));
const result = await agent.generate(process.argv.slice(2).join(" ") || "Say hello.");
if (result.status !== "completed") throw new Error(result.error?.message ?? `Execution ${result.status}`);
for (const message of result.messages) {
  for (const part of message.content) {
    if (part.type === "text") console.log(part.text);
  }
}
