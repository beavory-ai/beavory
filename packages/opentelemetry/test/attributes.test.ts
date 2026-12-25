import { expect, it } from "vitest";
import type { ModelUsage } from "@beavory/core";
import { TRACE_ATTRIBUTE } from "../src/index.js";
import { observationAttributes } from "../src/attributes.js";

it("exports the Beavory span attribute keys", () => {
  expect(TRACE_ATTRIBUTE).toEqual({
    OBSERVATION_TYPE: "beavory.observation.type",
    INPUT: "beavory.input",
    OUTPUT: "beavory.output",
    USAGE: "beavory.usage",
    MODEL_PARAMETERS: "beavory.model.parameters",
    COMPLETION_START_TIME: "beavory.completion_start_time",
    LEVEL: "beavory.level",
    STATUS_MESSAGE: "beavory.status_message",
    INSTRUCTIONS: "beavory.instructions",
    TRACE_NAME: "beavory.trace.name",
    TRACE_TAGS: "beavory.trace.tags",
    METADATA_PREFIX: "beavory.metadata.",
  });
});

it("writes observation attributes under the exported keys", () => {
  const attributes = observationAttributes("span", {
    input: "in",
    output: "out",
    usage: { inputTokens: 1, outputTokens: 2 } as ModelUsage,
    modelParameters: { temperature: 0 },
    completionStartTime: new Date(0),
    metadata: { purpose: "test" },
    level: "ERROR",
    statusMessage: "failed",
  });
  expect(Object.keys(attributes).sort()).toEqual(
    [
      TRACE_ATTRIBUTE.OBSERVATION_TYPE,
      TRACE_ATTRIBUTE.INPUT,
      TRACE_ATTRIBUTE.OUTPUT,
      TRACE_ATTRIBUTE.USAGE,
      TRACE_ATTRIBUTE.MODEL_PARAMETERS,
      TRACE_ATTRIBUTE.COMPLETION_START_TIME,
      TRACE_ATTRIBUTE.METADATA_PREFIX + "purpose",
      TRACE_ATTRIBUTE.LEVEL,
      TRACE_ATTRIBUTE.STATUS_MESSAGE,
      "gen_ai.usage.input_tokens",
      "gen_ai.usage.output_tokens",
    ].sort(),
  );
});
