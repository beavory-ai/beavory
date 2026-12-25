import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Agent, checkpoint, stream, text } from "@beavory/core";
import { ANSWER, INPUT, INSTRUCTIONS, STREAM_DELTAS, addTool, fixedModel, median } from "./fixed-model.mjs";

const WARMUPS = 300;
const CALLS = 2000;
const CASES = {
  plain: { answer: ANSWER, tools: 0, model: {} },
  tool: { answer: ANSWER, tools: 1, model: { tool: true } },
  stream: { answer: STREAM_DELTAS.join(""), tools: 0, model: { deltas: STREAM_DELTAS } },
};

async function run(name) {
  const { answer, tools, model } = CASES[name];
  let toolRuns = 0;
  const agent = new Agent({
    id: "benchmark-" + name, model: fixedModel(model), instructions: INSTRUCTIONS,
    ...(tools ? { tools: { add: addTool(() => { toolRuns++; }) } } : {}),
  });
  /** The stream case reads every event; the others use generate(). */
  const call = async () => {
    if (name !== "stream") return agent.generate(INPUT);
    let deltas = 0, end;
    for await (const event of agent.stream(INPUT)) {
      if (event.type === text.delta) deltas++;
      else if (event.type === stream.end) end = event.payload;
    }
    assert.equal(deltas, STREAM_DELTAS.length);
    return end;
  };
  const check = result => {
    assert.equal(result.status, "completed", JSON.stringify(result.error));
    assert.equal(result.messages.at(-1).content[0].text, answer);
  };
  try {
    let checkpoints = 0;
    for await (const event of agent.stream(INPUT)) if (event.type === checkpoint.committed) checkpoints++;
    assert.equal(checkpoints, 0, "A call that does not suspend must store no checkpoint");
    for (let index = 0; index < WARMUPS; index++) check(await call());
    globalThis.gc?.();
    toolRuns = 0;
    const samples = [];
    for (let index = 0; index < CALLS; index++) {
      const started = performance.now();
      const result = await call();
      samples.push(performance.now() - started);
      check(result);
    }
    assert.equal(toolRuns, tools * CALLS);
    const p95 = [...samples].sort((a, b) => a - b)[Math.floor(CALLS * 0.95)];
    return { name, checkpoints, medianUs: Math.round(median(samples) * 1000), p95Us: Math.round(p95 * 1000) };
  } finally { await agent.shutdown(); }
}

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(CASES);
for (const name of names) assert.ok(Object.hasOwn(CASES, name), "Unknown benchmark case: " + name);
const results = [];
for (const name of names) results.push(await run(name));
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, warmups: WARMUPS, calls: CALLS, results }, null, 2));
