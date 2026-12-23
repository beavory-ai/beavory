import { expect, it } from "vitest";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const DECLARATION_GLOBS = [
  "packages/*/dist/**/*.d.ts",
  "plugins/*/dist/**/*.d.ts",
  "plugins/database/*/dist/**/*.d.ts",
  "integrations/auth/*/dist/**/*.d.ts",
];

const BANNED = [
  { pattern: /\bstatus\??: string\b/, reason: "status fields are literal unions (R7)" },
  { pattern: /\bcause\??: string\b/, reason: "cause fields are literal unions (R7)" },
  { pattern: /\blistTool\(/, reason: "renamed listTools" },
  { pattern: /\bresumeSchema\b|\bresumeJsonSchema\b/, reason: "renamed responseSchema/responseJsonSchema" },
  { pattern: /\bscore_threshold\b/, reason: "renamed scoreThreshold" },
  { pattern: /\bbaseUrl\b/, reason: "URL options are baseURL" },
  { pattern: /\bmodelRef\b/, reason: "renamed model" },
  { pattern: /\bcreateTool\b/, reason: "renamed defineTool" },
  { pattern: /\bsearchBM25\b/, reason: "renamed searchText" },
  { pattern: /\bstopReason\b/, reason: "renamed reason" },
  { pattern: /\bGenerateOutcome\b/, reason: "replaced by StreamOutcome" },
  { pattern: /\bAgentResumeOptions\b|\bAgentExecutionOptions\b|\bAgentStreamOptions\b/, reason: "replaced by AgentCallOptions with resume/recover inputs" },
  { pattern: /\bQueuedInputReceipt\b|\bInputReceipt\b|\bContinuationReceipt\b/, reason: "replaced by ExecutionReceipt" },
  { pattern: /\bInvalidResumeResponse\b/, reason: "schema failures are InvalidData with details.target (spec R3)" },
  { pattern: /"tool\.update"|"node\.event"|"run\.start"/, reason: "renamed tool.progress, node.progress, graph.started" },
  { pattern: /modelId: string, options\?: JsonObject/, reason: "session.model.switch takes a ModelSelection and typed modelOptions (spec 6.6)" },
  { pattern: /\bModelOptions</, reason: "ModelOptionsFor replaces ModelOptions (spec 6.6)" },
  { pattern: /\b(payload|data|progress|output|response|result)\??: unknown\b/, reason: "public payloads are typed" },
  { pattern: /\brunGraph\b/, reason: "the store is a GraphCallOptions field (spec 6.7)" },
  { pattern: /\bGraphResult\b/, reason: "GraphOutcome replaces GraphResult (spec 6.7)" },
  { pattern: /GraphInvalid(Input|Update|Resume)/, reason: "graph data failures are InvalidData (R3)" },
  { pattern: /\bGraphAnswers\b/, reason: "graph answers are `{ interrupt, value }` records (spec 6.9)" },
  { pattern: /queue\.info|\bqueue:\s*\{\s*info/, reason: "Session queue is `count()`/`isEmpty()` (spec 6.9)" },
  { pattern: /\bmodelId:\s*string,\s*options/, reason: "model switch takes `model` and `modelOptions`" },
  { pattern: /\bScriptedProvider\b|\bModelScript\b|\btextDeltas\b/, reason: "renamed MockModel / MockModelScript; text takes an array" },
  { pattern: /\bAgentHarness\b/, reason: "internal MockRuntime; not exported" },
] as const;

/** Each exception names the declaration that owns the hit, so a new hit elsewhere in the file still fails. */
const ALLOWED: readonly { file: RegExp; owner: string; pattern: RegExp; reason: string }[] = [
  { file: /^packages\/core\/dist\/state\/schema\.d\.ts$/, owner: "RecordQuery", pattern: /status\?: string/, reason: "RecordQuery filters every record kind, so no single status union applies" },
  { file: /^packages\/core\/dist\/tools\/tool\.d\.ts$/, owner: "Tool", pattern: /checkResult\(result: unknown\)/, reason: "untrusted tool output validated at the boundary" },
  { file: /^packages\/core\/dist\/helpers\/schema-data\.d\.ts$/, owner: "parsePayload", pattern: /payload: unknown/, reason: "untrusted suspend payload validated at the boundary" },
  { file: /^packages\/core\/dist\/messages\/codec\.d\.ts$/, owner: "MessageCodec", pattern: /decode\(data: unknown\)/, reason: "untrusted input validated at the boundary" },
  { file: /^packages\/core\/dist\/events\/decision\.d\.ts$/, owner: "mergeDecision", pattern: /result: unknown/, reason: "hook decision values are plugin-defined" },
  { file: /^packages\/core\/dist\/events\/decision\.d\.ts$/, owner: "validateDecision", pattern: /result: unknown/, reason: "hook decision values are plugin-defined" },
  { file: /^packages\/opentelemetry\/dist\/types\.d\.ts$/, owner: "ObservationAttributes", pattern: /output\?: unknown/, reason: "free-form telemetry value" },
  { file: /^packages\/server\/dist\/http\/endpoint\.d\.ts$/, owner: "EndpointResult", pattern: /payload: unknown/, reason: "HTTP body serialised as JSON as-is" },
  { file: /^packages\/server\/dist\/http\/endpoint\.d\.ts$/, owner: "json", pattern: /payload: unknown/, reason: "HTTP body serialised as JSON as-is" },
  { file: /^plugins\/logger\/dist\/logger\.d\.ts$/, owner: "LogEntry", pattern: /payload: unknown/, reason: "event-specific payload serialised as-is; typed by the LogEntry union in slice 6 (plugin data)" },
  { file: /^plugins\/database\/postgresql\/dist\/versions\.d\.ts$/, owner: "writeVersions", pattern: /data: unknown/, reason: "internal row data written as JSONB" },
];
/** The top-level declaration a line belongs to. */
const DECLARATION = /^(?:export )?(?:declare )?(?:abstract )?(?:interface|type|class|function|const) (\w+)/;

it("published declarations use the wave 2 vocabulary", () => {
  const matches = DECLARATION_GLOBS.map(glob => ({ glob, found: globSync(glob, { cwd: ROOT }) }));
  for (const { glob, found } of matches) expect(found.length, `no declarations match ${glob}`).toBeGreaterThan(0);
  const files = matches.flatMap(match => match.found);
  const hits: string[] = [];
  for (const file of files) {
    const normalized = file.replaceAll("\\", "/");
    let owner = "";
    readFileSync(resolve(ROOT, file), "utf8").split("\n").forEach((line, index) => {
      owner = DECLARATION.exec(line)?.[1] ?? owner;
      for (const banned of BANNED) {
        if (!banned.pattern.test(line)) continue;
        if (ALLOWED.some(rule => rule.file.test(normalized) && rule.owner === owner && rule.pattern.test(line))) continue;
        hits.push(`${normalized}:${index + 1}: ${banned.pattern} (${banned.reason}) ${line.trim()}`);
      }
    });
  }
  expect(hits).toEqual([]);
});
