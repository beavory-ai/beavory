import { Agent, type ModelSelection } from "@beavory/core";

export function create{{className}}Agent(model: ModelSelection) {
  return new Agent({ id: "{{name}}", model, instructions: "You are a helpful assistant." });
}
