import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { componentFile, projectFiles, type ScaffoldMetadata } from "../src/scaffolding/templates.js";
import * as events from "../../core/src/events/type.js";
import type { Backend, ProjectOptions } from "../src/scaffolding/project-options.js";

const metadata: ScaffoldMetadata = {
  coreVersion: "0.1.5", openaiVersion: "0.1.4", zodVersion: "^4.6.7",
  typescriptVersion: "^6.0.0", nodeTypesVersion: "^24.0.0",
  backendVersions: { libsql: "0.1.3", postgresql: "0.1.2", mongodb: "0.1.1" },
  driverVersions: { libsql: "0.5.29", pg: "^8.16.3", mongodb: "^6.21.0", pgTypes: "^8.15.5" },
  hooks: { "ready": "notification", "context.prepare": "transformation", "turn.before": "decision" },
};
const TEMPLATES = fileURLToPath(new URL("../templates/", import.meta.url));
/**
 * APIs removed or renamed in wave 2 (spec section 8 and the declaration scan); no template may emit them.
 * Hand-kept: add an entry with every breaking (`!:`) rename or removal of a public API.
 */
const REMOVED_APIS = [
  { pattern: /\bdefineTool\b/, reason: "the function is createTool" },
  { pattern: /\bsearchText\b/, reason: "the method is searchBM25" },
  { pattern: /\bsession\.queue\b/, reason: "the queue is read with followUp.count() and followUp.isEmpty()" },
  { pattern: /\blistTool\(/, reason: "renamed listTools" },
  { pattern: /\bgetInstruction\(|\.limits\(\)/, reason: "renamed getInstructions and getLimits" },
  { pattern: /\bresumeSchema\b|\bresumeJsonSchema\b/, reason: "renamed responseSchema/responseJsonSchema" },
  { pattern: /\b(?:agent|graph)\.resume\(/, reason: "Agent and Graph take { resume } as the input of generate/run and stream" },
  { pattern: /\bnew Beavory</, reason: "Beavory infers its user type from the auth provider" },
  { pattern: /\boutputJsonSchema\b/, reason: "client calls take a zod outputSchema" },
  { pattern: /\blist\(\{\s*offset\b/, reason: "vector stores page with a cursor" },
  { pattern: /\b(?:ctx|context)\.emit\(/, reason: "renamed ctx.progress" },
  { pattern: /\bsession\.close\(/, reason: "Sessions end with dispose()" },
  { pattern: /\bschemaVersion\b/, reason: "plugin state uses version" },
  { pattern: /\bscore_threshold\b/, reason: "renamed scoreThreshold" },
  { pattern: /\bbaseUrl\b/, reason: "URL options are baseURL" },
  { pattern: /\bmodelRef\b/, reason: "renamed model" },
  { pattern: /\bstopReason\b/, reason: "renamed reason" },
  { pattern: /\bGenerateOutcome\b/, reason: "replaced by StreamOutcome" },
  { pattern: /\bAgentResumeOptions\b|\bAgentExecutionOptions\b|\bAgentStreamOptions\b/, reason: "replaced by AgentCallOptions" },
  { pattern: /\bQueuedInputReceipt\b|\bInputReceipt\b|\bContinuationReceipt\b/, reason: "replaced by ExecutionReceipt" },
  { pattern: /"tool\.update"|"node\.event"|"run\.start"|"graph\.(?:completed|failed)"/, reason: "renamed tool.progress, node.progress, graph.started, graph.end" },
  { pattern: /\brunGraph\b|\bGraphResult\b|\bGraphAnswers\b|GraphInvalid(?:Input|Update|Resume)/, reason: "replaced by the graph store option, GraphOutcome, answer records and InvalidData" },
  { pattern: /\bBetterAuthProvider\b/, reason: "renamed BetterAuth" },
] as const;
/** `generate()` resolves provider failures, so a generated script must check the outcome itself. */
const REPORTS_FAILED_OUTCOME = 'if (result.status !== "completed") throw new Error(result.error?.message ?? `Execution ${result.status}`);';

describe("scaffold templates", () => {
  const configurations: ProjectOptions[] = [
    { controller: false, session: false, backend: "memory" },
    ...(["memory", "libsql", "postgresql", "mongodb"] as Backend[]).flatMap(backend =>
      [false, true].map(session => ({ controller: true, session, backend }))),
  ];

  it.each(configurations)("composes only selected capabilities: %j", options => {
    const files = projectFiles("my-app", metadata, options);
    const manifest = JSON.parse(files["package.json"]!);
    expect(Object.hasOwn(files, "src/controllers/main.ts")).toBe(options.controller);
    expect(Object.hasOwn(files, "src/sessions/chat.ts")).toBe(options.session);
    expect(Object.hasOwn(files, "src/storage.ts")).toBe(options.backend !== "memory");
    const expectedDependencies: Record<string, string> = {
      "@beavory/core": "^0.1.5", "@beavory/openai": `^${metadata.openaiVersion}`, zod: metadata.zodVersion,
    };
    if (options.backend !== "memory") {
      expectedDependencies[`@beavory/${options.backend}`] = `^${metadata.backendVersions[options.backend]}`;
      const driver = options.backend === "postgresql" ? "pg" : options.backend;
      expectedDependencies[driver] = metadata.driverVersions[driver];
      expect(files["src/main.ts"]).toContain("await storage.close()");
    }
    expect(manifest.dependencies).toEqual(expectedDependencies);
    for (const [name, range] of Object.entries(manifest.dependencies as Record<string, string>))
      if (name.startsWith("@beavory/")) expect(range).toMatch(/^\^/);
    expect(manifest.devDependencies["@types/pg"]).toBe(options.backend === "postgresql" ? metadata.driverVersions.pgTypes : undefined);
    expect(files[".env.example"]!.includes("LIBSQL_PATH")).toBe(options.backend === "libsql");
    expect(files[".env.example"]!.includes("POSTGRES_URL")).toBe(options.backend === "postgresql");
    expect(files[".env.example"]!.includes("MONGODB_URL")).toBe(options.backend === "mongodb");
    expect(files[".gitignore"]!.includes("*.db-*")).toBe(options.backend === "libsql");
    if (options.controller) {
      expect(files["src/controllers/main.ts"]).toBe(componentFile("controller", "main", {}, metadata).content);
      expect(files["src/main.ts"]).toContain("await controller.initialize()");
      expect(files["src/main.ts"]).toContain("await controller.dispose()");
    }
    if (options.session) {
      expect(files["src/main.ts"]).toContain("await session.thread.create");
      expect(files["src/main.ts"]).toContain("session.followUp(");
      for (const terminal of ["end", "error", "suspended"]) expect(files["src/main.ts"]).toContain(`stream.${terminal}`);
      expect(files["src/main.ts"]).toContain("unsubscribe()");
    } else expect(files["src/main.ts"]).toContain(REPORTS_FAILED_OUTCOME);
    expect(Object.values(files).join("\n")).not.toMatch(/\{\{\w+\}\}/);
  });

  it.each([
    { controller: false, session: true, backend: "memory" },
    { controller: false, session: false, backend: "libsql" },
    { controller: true, session: false, backend: "unknown" },
  ])("rejects impossible configuration: %j", options => {
    expect(() => projectFiles("my-app", metadata, options as ProjectOptions)).toThrow(/Controller/);
  });

  it("covers every built-in event exported by core", () => {
    function names(value: unknown): string[] {
      if (typeof value === "string") return [value];
      if (value && typeof value === "object") return Object.values(value).flatMap(names);
      return [];
    }
    const { hookKinds, ...definitions } = events;
    const expected = [...new Set(Object.values(definitions).flatMap(names))].sort();
    expect(Object.keys(hookKinds).sort()).toEqual(expected);
    for (const event of expected) {
      const file = componentFile("plugin", "event-check", { type: "hook", event }, { ...metadata, hooks: hookKinds });
      expect(file.content).toContain(`beavory.hook("${event}"`);
      expect(file.content.includes("return event.payload")).toBe(hookKinds[event] === "transformation");
    }
  });
  it("creates a complete ESM project with supplied dependency versions and environment configuration", () => {
    const files = projectFiles("my-app", metadata);
    expect(Object.keys(files).sort()).toEqual([".env.example", ".gitignore", "README.md", "package.json", "src/agents/assistant.ts", "src/main.ts", "tsconfig.json"]);
    const manifest = JSON.parse(files["package.json"]!);
    expect(manifest.dependencies).toEqual({ "@beavory/core": "^0.1.5", "@beavory/openai": "^0.1.4", zod: "^4.6.7" });
    expect(manifest.scripts.start).toContain("dist/main.js");
    expect(files["src/main.ts"]).toContain('"./agents/assistant.js"');
    expect(files["src/main.ts"]).toContain("if (!apiKey || !model)");
    expect(files["src/main.ts"]).toContain(REPORTS_FAILED_OUTCOME);
    expect(files[".gitignore"]).toContain("!.env.example");
    expect(Object.values(files).join("\n")).not.toMatch(/\{\{\w+\}\}/);
  });

  it("adds no CLI script or package to a new project", () => {
    const manifest = JSON.parse(projectFiles("my-app", metadata)["package.json"]!);
    expect(manifest.scripts).not.toHaveProperty("dev");
    expect(manifest.dependencies).toEqual({ "@beavory/core": "^0.1.5", "@beavory/openai": "^0.1.4", zod: "^4.6.7" });
    expect(manifest.devDependencies).not.toHaveProperty("@beavory/cli");
  });

  it("creates a graph module with the name as its id", () => {
    const file = componentFile("graph", "my-example", {}, metadata);
    expect(file.path).toBe("src/graphs/my-example.ts");
    expect(file.content).toContain("export const myExampleGraph = new Graph(");
    expect(file.content).toContain('id: "my-example"');
    expect(file.content).toContain('from "@beavory/graph"');
  });

  it("emits no removed or renamed API", () => {
    const hits = readdirSync(TEMPLATES, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .flatMap(entry => {
        const file = join(entry.parentPath, entry.name);
        return readFileSync(file, "utf8").split("\n").flatMap((line, index) => REMOVED_APIS
          .filter(({ pattern }) => pattern.test(line))
          .map(({ reason }) => `${file}:${index + 1}: ${reason}: ${line.trim()}`));
      });
    expect(hits).toEqual([]);
  });

  it("rejects incomplete template data instead of writing unresolved placeholders", () => {
    expect(() => projectFiles("my-app", { ...metadata, coreVersion: undefined } as unknown as ScaffoldMetadata)).toThrow(/coreVersion/);
  });

  it.each(["agent", "tool", "controller"])("creates a named %s module without import-time execution", (kind) => {
    const file = componentFile(kind, "my-example", {}, metadata);
    expect(file.path).toBe(`src/${kind}s/my-example.ts`);
    expect(file.content).toContain(kind === "tool" ? "myExampleTool" : `createMyExample${kind === "agent" ? "Agent" : "Controller"}`);
    expect(file.content).not.toContain("await ");
  });

  it("scaffolds the tool with inputSchema", () => {
    const { content } = componentFile("tool", "my-example", {}, metadata);
    expect(content).toContain("inputSchema:");
    expect(content).not.toContain("  schema: z.");
  });

  it("creates a Session factory using the caller's Controller and SessionOptions", () => {
    const file = componentFile("session", "my-chat", {}, metadata);
    expect(file.path).toBe("src/sessions/my-chat.ts");
    expect(file.content).toContain("createMyChatSession");
    expect(file.content).toContain("controller.createSession(options)");
    expect(file.content).not.toContain("new Session");
    expect(file.content).not.toContain("initialize()");
  });

  it.each([
    ["basic", "TODO: Register"], ["tool", "beavory.tools.register(this.tool)"],
    ["provider", "beavory.models.register(this.provider)"], ["storage", "beavory.storage.register(this.backend)"],
    ["capability", "beavory.registry.register(this.kind, this.id, this.value)"],
  ])("creates the %s plugin with caller-owned registration values", (type, registration) => {
    const file = componentFile("plugin", "my-plugin", { type }, metadata);
    expect(file.path).toBe("src/plugins/my-plugin.ts");
    expect(file.content).toContain("class MyPluginPlugin implements Plugin");
    expect(file.content).toContain(registration);
    expect(file.content).toContain("beavory.defer()");
  });

  it("returns transformation payloads and leaves other hook kinds as no-op placeholders", () => {
    for (const [event, kind] of Object.entries(metadata.hooks)) {
      const { content } = componentFile("plugin", "observer", { type: "hook", event }, metadata);
      expect(content).toContain(`beavory.hook("${event}"`);
      expect(content.includes("return event.payload")).toBe(kind === "transformation");
    }
  });

  it.each([
    ["unknown", {}], ["agent", { type: "basic" }], ["tool", { event: "ready" }],
    ["plugin", { type: "unknown" }], ["plugin", { event: "ready" }],
    ["plugin", { type: "hook" }], ["plugin", { type: "hook", event: "unknown" }],
    ["plugin", { type: "hook", event: "toString" }],
  ])("rejects unsupported kind/options: %s %j", (kind, options) => {
    expect(() => componentFile(kind, "example", options, metadata)).toThrow(Error);
  });
});
