import { defineTool } from "@beavory/core/tool";
import { z } from "zod";

export const {{variableName}}Tool = defineTool({
  name: "{{name}}",
  description: "TODO: Describe this tool.",
  inputSchema: z.object({ input: z.string() }),
  execute: ({ input }) => {
    // TODO: Implement the tool using the validated input.
    return { input };
  },
});
