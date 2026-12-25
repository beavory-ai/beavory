import { expect, it, onTestFinished } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

it("writes only the OpenAI provider from a models.dev source", () => {
  const root = mkdtempSync(join(tmpdir(), "beavory-models-update-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "api.json"),
    output = join(root, "profiles.json");
  writeFileSync(
    source,
    JSON.stringify({
      openai: { models: { "gpt-5": { name: "GPT-5", limit: { context: 400000 } } } },
      openrouter: { api: "https://openrouter.ai/api/v1", models: { "x/y": { name: "Y" } } },
    }),
  );
  execFileSync(process.execPath, [
    resolve("scripts/update-model-profiles.mjs"),
    "--source",
    source,
    "--out",
    output,
  ]);
  const data = JSON.parse(readFileSync(output, "utf8"));
  expect(Object.keys(data.providers)).toEqual(["openai"]);
  expect(data.providers.openai).toMatchObject({
    api: null,
    models: { "gpt-5": { name: "GPT-5", contextWindow: 400000 } },
  });
  expect(data.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(Number.isNaN(Date.parse(data.fetchedAt))).toBe(false);
});
