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
  { pattern: /"tool\.update"|"node\.event"|"run\.start"/, reason: "renamed tool.progress, node.progress, graph.started" },
  { pattern: /\b(payload|data|progress|output|response|result)\??: unknown\b/, reason: "public payloads are typed" },
] as const;

const ALLOWED: readonly { file: RegExp; pattern: RegExp; reason: string }[] = [
  { file: /^packages\/core\/dist\/state\/schema\.d\.ts$/, pattern: /status\?: string/, reason: "RecordQuery filters every record kind, so no single status union applies" },
  { file: /^packages\/core\/dist\/tools\/tool\.d\.ts$/, pattern: /checkResult\(result: unknown\)/, reason: "untrusted tool output validated at the boundary" },
  { file: /^packages\/core\/dist\/messages\/codec\.d\.ts$/, pattern: /decode\(data: unknown\)/, reason: "untrusted input validated at the boundary" },
  { file: /^packages\/core\/dist\/events\/decision\.d\.ts$/, pattern: /result: unknown/, reason: "hook decision values are plugin-defined" },
  { file: /^packages\/opentelemetry\/dist\/types\.d\.ts$/, pattern: /output\?: unknown/, reason: "free-form telemetry value" },
  { file: /^packages\/server\/dist\/http\/endpoint\.d\.ts$/, pattern: /payload: unknown/, reason: "HTTP body serialised as JSON as-is" },
  { file: /^plugins\/logger\/dist\/logger\.d\.ts$/, pattern: /payload: unknown/, reason: "log entry payload is event-specific and serialised as-is" },
  { file: /^plugins\/database\/postgresql\/dist\/versions\.d\.ts$/, pattern: /data: unknown/, reason: "internal row data written as JSONB" },
];

it("published declarations use the wave 2 vocabulary", () => {
  const matches = DECLARATION_GLOBS.map(glob => ({ glob, found: globSync(glob, { cwd: ROOT }) }));
  for (const { glob, found } of matches) expect(found.length, `no declarations match ${glob}`).toBeGreaterThan(0);
  const files = matches.flatMap(match => match.found);
  const hits: string[] = [];
  for (const file of files) {
    const normalized = file.replaceAll("\\", "/");
    readFileSync(resolve(ROOT, file), "utf8").split("\n").forEach((line, index) => {
      for (const banned of BANNED) {
        if (!banned.pattern.test(line)) continue;
        if (ALLOWED.some(rule => rule.file.test(normalized) && rule.pattern.test(line))) continue;
        hits.push(`${normalized}:${index + 1}: ${banned.pattern} (${banned.reason}) ${line.trim()}`);
      }
    });
  }
  expect(hits).toEqual([]);
});
