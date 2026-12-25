import { it } from "vitest";
import { z } from "zod";
import { createTool } from "../../src/tools/tool.js";
import { ToolMessage } from "../../src/messages/message.js";

it("types execute and resume against outputSchema", () => {
  if (false) {
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.number() }),
      // @ts-expect-error The result must match outputSchema
      execute: async () => ({ n: "x" }),
    });
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.number() }),
      // @ts-expect-error A ToolMessage is not an outputSchema value
      execute: async () => new ToolMessage("x"),
    });
    createTool({
      payloadSchema: z.json(),
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.number() }),
      responseSchema: z.string(),
      execute: (_input, context) => context.suspend({}),
      // @ts-expect-error resume results must match outputSchema too
      resume: () => ({ n: "x" }),
    });
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({ q: z.string() }),
      outputSchema: z.object({ n: z.number().default(1) }),
      execute: async ({ q }) => (q ? { n: q.length } : { n: 2 }),
    });
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.number().default(1) }),
      execute: async () => ({}),
    });
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.string().transform(Number) }),
      execute: async () => ({ n: "2" }),
    });
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.string().transform(Number) }),
      // @ts-expect-error execute returns the schema input, not the transformed output
      execute: async () => ({ n: 2 }),
    });
    createTool({
      name: "t",
      description: "d",
      inputSchema: z.object({}),
      execute: async () => new ToolMessage("x"),
    });
  }
});
