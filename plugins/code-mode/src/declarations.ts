import type { Tool } from "@tessar/core";

type Schema = { [key: string]: unknown };

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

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

/** Renders the `declare const codemode: { ... };` block the model reads to learn which functions a script can call. */
export function renderDeclarations(tools: readonly Tool[]): string {
  const lines = tools.map((tool) => {
    const doc = tool.description ? `  ${docComment(tool.description)}\n` : "";
    return `${doc}  ${propertyKey(tool.name)}(input: ${render(tool.inputJsonSchema)}): Promise<unknown>;`;
  });
  return `declare const codemode: {\n${lines.join("\n")}\n};`;
}

export function runCodeDescription(tools: readonly Tool[]): string {
  return [
    "Run a JavaScript script that calls the listed functions and returns a JSON value.",
    "Call a function as `await codemode.<name>(input)` (or `codemode[\"name\"](input)` for names that are not identifiers) and `return` the final value.",
    "Only the declared functions are available: scripts cannot use `require`, `import`, `fetch`, `process` or files.",
    "Filter and summarize data inside the script and return only what is needed.",
    "Call functions in a fixed order; do not let `Date.now()` or `Math.random()` decide which calls happen, because the script may be replayed after an approval.",
    "",
    renderDeclarations(tools),
  ].join("\n");
}
