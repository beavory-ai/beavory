import type { Tool } from "@beavory/core";

type Schema = { [key: string]: unknown };

export const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const APPROVAL_NOTE = "/** Requires approval. */";

function render(schema: unknown): string {
  if (typeof schema !== "object" || schema === null) return "unknown";
  const s = schema as Schema;
  if (Array.isArray(s.enum)) return s.enum.map((value) => JSON.stringify(value)).join(" | ") || "unknown";
  if (s.const !== undefined) return JSON.stringify(s.const);
  const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined;
  if (union !== undefined) return union.map(render).join(" | ") || "unknown";
  if (Array.isArray(s.type)) return s.type.map((type) => render({ ...s, type })).join(" | ");
  switch (s.type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const item = render(s.items);
      return /[|&]/.test(item) ? `(${item})[]` : `${item}[]`;
    }
    case "object":
      return renderObject(s);
    default:
      return "unknown";
  }
}

function renderObject(s: Schema): string {
  const properties = (s.properties ?? {}) as Record<string, unknown>;
  const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
  const members = Object.entries(properties).map(([key, value]) => {
    const description = (value as Schema | null)?.description;
    const doc = typeof description === "string" && description !== "" ? `${docComment(description)} ` : "";
    return `${doc}${propertyKey(key)}${required.has(key) ? "" : "?"}: ${render(value)}`;
  });
  if (members.length === 0) return "{ [key: string]: unknown }";
  return `{ ${members.join("; ")} }`;
}

// One-line JSDoc that a description cannot close early.
function docComment(text: string): string {
  return `/** ${text.replace(/\*\//g, "* /").replace(/\s*\n\s*/g, " ")} */`;
}

function propertyKey(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

/** One tool's member declaration: its description and approval as doc comments, input and output types from its schemas. */
export function renderToolDeclaration(path: string, tool: Tool, approval: boolean): string {
  const name = path.slice(path.indexOf(".") + 1);
  const output = tool.outputJsonSchema === undefined ? "unknown" : render(tool.outputJsonSchema);
  return [
    ...(tool.description ? [docComment(tool.description)] : []),
    ...(approval ? [APPROVAL_NOTE] : []),
    `${propertyKey(name)}(input: ${render(tool.inputJsonSchema)}): Promise<${output}>;`,
  ].join("\n");
}

/** The `declare const <namespace>: { ... };` block for a namespace's tools; `approvals` holds paths. */
export function renderNamespaceDeclaration(namespace: string, tools: readonly Tool[], approvals: ReadonlySet<string>): string {
  const members = tools.map((tool) => {
    const path = `${namespace}.${tool.name}`;
    return renderToolDeclaration(path, tool, approvals.has(path)).replace(/^/gm, "  ");
  });
  return `declare const ${namespace}: {\n${members.join("\n")}\n};`;
}

/** The `codemode` description: how to discover tools, the rules, the namespaces and the pinned tools' declarations. */
export function runCodeDescription(
  tools: Readonly<Record<string, readonly Tool[]>>,
  approvals: ReadonlySet<string>,
  pinned: readonly string[] = [],
): string {
  const namespaces = Object.entries(tools).map(([namespace, list]) => `- \`${namespace}\` (${list.length} ${list.length === 1 ? "tool" : "tools"})`);
  const declarations = pinned.map((path) => {
    const dot = path.indexOf(".");
    const tool = tools[path.slice(0, dot)]!.find((t) => t.name === path.slice(dot + 1))!;
    return `// ${path}\n${renderToolDeclaration(path, tool, approvals.has(path))}`;
  });
  return [
    "Run a JavaScript script and return a JSON value. Scripts call tools through namespaces.",
    "",
    "## Workflow",
    "`codemode.search(query)` and `codemode.describe(pathOrNamespace)` return values you can use in the same script, so one script can find a tool and return its declaration:",
    "`const { results } = await codemode.search(\"list events\"); return await codemode.describe(results[0].path);`",
    "Once you know the declaration, call the tool in the next script: `return await <namespace>.<tool>(input);`",
    "",
    "## Rules",
    "- The only globals are the namespaces below, `codemode` and `console`, plus standard JavaScript. Scripts cannot use `require`, `import`, `fetch`, `process` or files.",
    `- Never guess a function. If you have not seen its declaration in this conversation, search and describe it first.${pinned.length > 0 ? " Pinned tools below need no search." : ""}`,
    "- Call a tool as `await <namespace>.<tool>(input)`, or `<namespace>[\"tool-name\"](input)` when its name is not an identifier.",
    "- Filter and summarize data inside the script and return only what is needed.",
    "- Call tools in a fixed order; do not let `Date.now()` or `Math.random()` decide which calls happen, because the script may be replayed after an approval.",
    ...(approvals.size > 0 ? ["- Some calls need approval: the run pauses and resumes after the person answers."] : []),
    "",
    "## Namespaces",
    ...namespaces,
    ...(declarations.length > 0 ? ["", "## Pinned tools", declarations.join("\n\n")] : []),
  ].join("\n");
}
