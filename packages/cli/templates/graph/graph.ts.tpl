import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

export const {{variableName}}Graph = new Graph({ id: "{{name}}", state: { topic: last(z.string().optional()), summary: last(z.string().optional()) } })
  .node("prepare", (state) => ({ topic: state.topic ?? "{{name}}" }))
  .node("finish", (state) => ({ summary: `Finished ${state.topic}` }))
  .edge("prepare", "finish")
  .edge("finish", END)
  .start("prepare");
