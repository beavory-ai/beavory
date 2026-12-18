import type { Tool } from "@tessar/core";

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

export function runCodeDescription(tools: Readonly<Record<string, readonly Tool[]>>, approvals: ReadonlySet<string>): string {
  return [
    "Run a JavaScript script that calls the declared functions and returns a JSON value.",
    "Call a function as `await <namespace>.<name>(input)` (or `<namespace>[\"name\"](input)` for names that are not identifiers) and `return` the final value.",
    "Only the declared functions are available: scripts cannot use `require`, `import`, `fetch`, `process` or files.",
    "Filter and summarize data inside the script and return only what is needed.",
    "Call functions in a fixed order; do not let `Date.now()` or `Math.random()` decide which calls happen, because the script may be replayed after an approval.",
    "",
    Object.entries(tools).map(([namespace, list]) => renderNamespaceDeclaration(namespace, list, approvals)).join("\n\n"),
  ].join("\n");
}
