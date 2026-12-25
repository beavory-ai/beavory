import { expect, it } from "vitest";
import { MockReranker } from "../src/testing/index.js";

it("ranks by the share of query words with ties in input order", async () => {
  const results = await new MockReranker().rerank("red apple pie", [
    "blue ocean",
    "apple tart",
    "Red apple PIE!",
    "pie crust",
  ]);
  expect(results.map(({ document, score }) => [document, score])).toEqual([
    ["Red apple PIE!", 1],
    ["apple tart", 1 / 3],
    ["pie crust", 1 / 3],
    ["blue ocean", 0],
  ]);
});

it("keeps scores at or above the threshold and at most topK results", async () => {
  const reranker = new MockReranker();
  const documents = ["one two", "one", "two", "three"];
  const kept = await reranker.rerank("one two", documents, { scoreThreshold: 0.5 });
  expect(kept.map(result => result.document)).toEqual(["one two", "one", "two"]);
  const top = await reranker.rerank("one two", documents, { topK: 2, scoreThreshold: 0.5 });
  expect(top.map(result => result.document)).toEqual(["one two", "one"]);
});

it("reads the three document shapes and returns the original objects", async () => {
  const text = { text: "alpha beta" };
  const record = { id: "r1", content: { text: "alpha" }, score: 0.2 };
  const results = await new MockReranker().rerank("alpha beta", ["beta", text, record]);
  expect(results).toEqual([
    { document: text, score: 1 },
    { document: "beta", score: 0.5 },
    { document: record, score: 0.5 },
  ]);
  expect(results[0]!.document).toBe(text);
  expect(results[2]!.document).toBe(record);
});

it("scores every document 0 for a query without words", async () => {
  const results = await new MockReranker().rerank("?!", ["a", "b"]);
  expect(results).toEqual([{ document: "a", score: 0 }, { document: "b", score: 0 }]);
});

it("rejects an invalid topK", async () => {
  for (const topK of [0, 1.5, -1])
    await expect(new MockReranker().rerank("q", ["q"], { topK })).rejects.toMatchObject({
      name: "BeavoryRagError",
      code: "InvalidConfiguration",
    });
});

it("rejects with the reason of an aborted signal", async () => {
  const reason = new Error("stopped");
  await expect(new MockReranker().rerank("q", ["q"], { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
});

it("validates its call like OpenAIReranker", async () => {
  const reranker = new MockReranker();
  const code = (value: string) => expect.objectContaining({ name: "BeavoryRagError", code: value });
  await expect(reranker.rerank(1 as never, ["a"])).rejects.toEqual(code("InvalidData"));
  await expect(reranker.rerank("a", "a" as never)).rejects.toEqual(code("InvalidData"));
  await expect(reranker.rerank("a", [{ text: 1 }] as never)).rejects.toEqual(code("InvalidData"));
  await expect(reranker.rerank("a", [null] as never)).rejects.toEqual(code("InvalidData"));
  for (const options of [null, [], 5, { scoreThreshold: Number.NaN }, { scoreThreshold: "1" }, { signal: {} }])
    await expect(reranker.rerank("a", ["a"], options as never)).rejects.toEqual(code("InvalidConfiguration"));
});
