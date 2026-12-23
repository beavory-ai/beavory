import { expect, it } from "vitest";
import type { ModelUsage } from "@tessar/core";
import { TRACE_ATTRIBUTE } from "../src/index.js";
import { observationAttributes } from "../src/attributes.js";

it("exports the Tessar span attribute keys", () => {
  expect(TRACE_ATTRIBUTE).toEqual({
    OBSERVATION_TYPE: "tessar.observation.type",
    INPUT: "tessar.input",
    OUTPUT: "tessar.output",
    USAGE: "tessar.usage",
    MODEL_PARAMETERS: "tessar.model.parameters",
    COMPLETION_START_TIME: "tessar.completion_start_time",
    LEVEL: "tessar.level",
    STATUS_MESSAGE: "tessar.status_message",
    INSTRUCTIONS: "tessar.instructions",
    TRACE_NAME: "tessar.trace.name",
    TRACE_TAGS: "tessar.trace.tags",
    METADATA_PREFIX: "tessar.metadata.",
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
