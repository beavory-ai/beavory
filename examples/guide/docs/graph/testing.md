---
title: Test a graph
description: "Test nodes, routes and whole runs without a real model."
---

# Test a graph

Nodes and routes are plain functions, so you can test each one alone, and then the graph with a scripted model.

## Write the tests

Because routes and nodes are plain functions in their own files, you can test each part on its own. A route is a pure function of the state:

```ts
// test/routes.test.ts
import { END } from "@beavory/graph";
import { expect, test } from "vitest";
import { afterAnalyze } from "../src/routes.js";

const base = { topic: "x", notes: [], summary: undefined, approved: undefined };

test("goes back to research until the notes are ready", () => {
  expect(afterAnalyze({ ...base, rounds: 1, ready: false })).toBe("research");
  expect(afterAnalyze({ ...base, rounds: 3, ready: false })).toBe(END);
});
```

To run the whole graph without a model, replace the shared model with a `MockModel` from `@beavory/core/testing`. Its responses play in order, one per model call:

```ts
// test/report.test.ts
import { expect, test, vi } from "vitest";
import { report } from "../src/graph.js";

vi.mock("../src/model.js", async () => {
  const { MockModel } = await import("@beavory/core/testing");
  return {
    model: new MockModel([
      { text: "Fact one." },
      { text: "NEED MORE" },
      { text: "Fact two." },
      { text: "Both facts, in one paragraph." },
    ]),
  };
});

test("researches twice, then asks for approval", async () => {
  const paused = await report.run({ topic: "solid-state batteries" });
  expect(paused).toMatchObject({ status: "suspended", state: { rounds: 2, ready: true } });
  const answers = [{ interrupt: paused.interrupts[0]!, value: { approved: true } }];
  const done = await report.run({ resume: { checkpoint: paused.checkpoint!, answers } });
  expect(done.state.approved).toBe(true);
});
```

See [Testing](../../reference/testing.md) for `MockModel`, including scripted tool calls and errors.
