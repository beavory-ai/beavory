import { END, Graph, last } from "@tessar/graph";

export const {{variableName}}Graph = new Graph({ id: "{{name}}", state: { topic: last<string>(), summary: last<string>() } })
  .node("prepare", (state) => ({ topic: state.topic ?? "{{name}}" }))
  .node("finish", (state) => ({ summary: `Finished ${state.topic}` }))
  .edge("prepare", "finish")
  .edge("finish", END)
  .start("prepare");
