import { expect, it } from "vitest";
import { BeavoryRagError } from "../src/index.js";
import { MockEmbedding, type MockEmbeddingOptions } from "../src/testing/index.js";

function cosine(left: number[], right: number[]): number {
  const dot = left.reduce((sum, value, index) => sum + value * right[index]!, 0);
  return dot / (Math.hypot(...left) * Math.hypot(...right));
}

it("is deterministic across instances", async () => {
  const first = await new MockEmbedding().embedQuery("Ship the release on Friday");
  const second = await new MockEmbedding().embedDocuments(["Ship the release on Friday", { text: "Ship the release on Friday" }]);
  expect(first).toHaveLength(64);
  expect(second).toEqual([first, first]);
});

it("places texts with shared words closer", async () => {
  const [pie, apple, ocean] = await new MockEmbedding().embedDocuments(["red apple pie", "apple pie", "blue ocean"]);
  expect(cosine(pie!, apple!)).toBeGreaterThan(cosine(pie!, ocean!));
});

it("gives text without words a nonzero vector", async () => {
  const embedding = new MockEmbedding({ dimensions: 8 });
  const expected = [1, 0, 0, 0, 0, 0, 0, 0];
  expect(await embedding.embedQuery("!!!")).toEqual(expected);
  expect(await embedding.embedDocuments(["", "!!!"])).toEqual([expected, expected]);
});

it("names the mock model and uses the configured dimensions", () => {
  expect(new MockEmbedding().ref).toEqual({ providerId: "mock", modelId: "test" });
  expect(new MockEmbedding().dimensions).toBe(64);
  const custom = new MockEmbedding({ dimensions: 3, modelId: "small" });
  expect(custom.ref).toEqual({ providerId: "mock", modelId: "small" });
  expect(custom.dimensions).toBe(3);
});

it("rejects invalid options", () => {
  for (const options of [{ dimensions: 0 }, { dimensions: 1.5 }, { dimensions: "8" }, { modelId: "" }, { extra: 1 }]) {
    expect(() => new MockEmbedding(options as MockEmbeddingOptions), JSON.stringify(options)).toThrow(
      expect.objectContaining({ name: "BeavoryRagError", code: "InvalidConfiguration" }),
    );
  }
  expect(() => new MockEmbedding(null as never)).toThrow(BeavoryRagError);
});

it("rejects with the reason of an aborted signal", async () => {
  const reason = new Error("stopped");
  const signal = AbortSignal.abort(reason);
  const embedding = new MockEmbedding();
  await expect(embedding.embedQuery("text", { signal })).rejects.toBe(reason);
  await expect(embedding.embedDocuments(["text"], { signal })).rejects.toBe(reason);
});
