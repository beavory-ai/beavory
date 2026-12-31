import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OpenAIChat } from "../src/provider.js";
import { providerFor, resetProfilesForTest } from "../src/profiles.js";

// Present in the bundled data; the fixture gives it different values.
const MODEL = "gpt-4.1";
const OPENROUTER = "https://openrouter.ai/api/v1";
const LOCAL = "http://localhost:11434/v1";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const document = {
  openai: {
    id: "openai",
    models: {
      [MODEL]: {
        name: "GPT fixture",
        limit: { context: 111, input: 100, output: 11 },
        cost: { input: 1, output: 2 },
        tool_call: true,
      },
    },
  },
  openrouter: {
    id: "openrouter",
    name: "OpenRouter",
    api: OPENROUTER,
    models: {
      "vendor/one": {
        name: "One",
        limit: { context: 222, input: 200, output: 22 },
        cost: { input: 3, output: 4 },
      },
      "vendor/two": {
        name: "Two",
        limit: { context: 333, input: 300, output: 33 },
        cost: { input: 5, output: 6 },
      },
    },
  },
};
const fetchMock = vi.fn<typeof fetch>();

function serve(body: unknown = document, status = 200) {
  fetchMock.mockImplementation(
    async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
      }),
  );
}
/** An endless body of 1 MiB chunks that counts pulls and records cancellation. */
function endless(init: ResponseInit = {}) {
  const state = { pulls: 0, cancelled: false };
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++;
        controller.enqueue(chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  fetchMock.mockResolvedValue(new Response(body, init));
  return state;
}
function chat(model: string, baseURL?: string) {
  return new OpenAIChat({ apiKey: "fixture", model, ...(baseURL ? { baseURL } : {}) });
}

beforeEach(() => {
  resetProfilesForTest();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetProfilesForTest();
});

it("matches endpoints by base URL", async () => {
  serve();
  await chat(MODEL).refreshProfile();
  expect(providerFor("https://api.openai.com/v1")).toBe("openai");
  expect(providerFor("https://openrouter.ai/api/v1/")).toBe("openrouter");
  expect(providerFor("https://OpenRouter.ai/api/v1")).toBe("openrouter");
  expect(providerFor("https://user:pass@openrouter.ai/api/v1?token=x")).toBe("openrouter");
  expect(providerFor("https://openrouter.ai:443/api/v1")).toBe("openrouter");
  expect(providerFor(LOCAL)).toBeNull();
});

it("matches no provider for a non-http(s) base URL", async () => {
  serve({ ...document, custom: { id: "custom", api: "custom:/v1", models: { one: { name: "One" } } } });
  await chat(MODEL).refreshProfile();
  expect(providerFor("custom:/v1")).toBeNull();
  expect(providerFor("other:/v1")).toBeNull();
  expect(providerFor("file:///v1")).toBeNull();
});

it("reads bundled OpenAI profiles without I/O", () => {
  const model = chat(MODEL);
  expect(model.profile().contextWindow).not.toBeNull();
  expect(model.profile().metadata.sourceRevision).toMatch(/^sha256:/);
  expect(model.models().length).toBeGreaterThan(1);
  expect(model.models()[0]!.modelId).toBe(MODEL);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fills profiles and the model list of matched endpoints after a refresh", async () => {
  serve();
  const model = chat("vendor/two", OPENROUTER);
  expect(model.profile().contextWindow).toBeNull();
  const refreshed = await model.refreshProfile();
  expect(refreshed.contextWindow).toBe(333);
  expect(model.profile()).toMatchObject({
    providerId: "openai",
    modelId: "vendor/two",
    contextWindow: 333,
    metadata: { freshness: "fresh", completeness: "partial" },
  });
  expect(model.profile().metadata.provenance.contextWindow).toMatch(/^models\.dev:sha256:/);
  expect(model.models().map((profile) => profile.modelId)).toEqual(["vendor/two", "vendor/one"]);
  expect(model.models()[1]).toMatchObject({ contextWindow: 222, connectionId: model.ref.connectionId });
  expect(Object.isFrozen(model.profile().capabilities)).toBe(true);
});

it("names the service of the endpoint, also for a model it does not list", async () => {
  expect(chat(MODEL).profile().providerName).toBe("OpenAI");
  serve();
  await chat(MODEL).refreshProfile();
  expect(chat("vendor/one", OPENROUTER).models().map(({ providerName }) => providerName)).toEqual(["OpenRouter", "OpenRouter"]);
  expect(chat("vendor/new", OPENROUTER).profile()).toMatchObject({ providerName: "OpenRouter", metadata: { completeness: "unavailable" } });
  expect(chat("llama3", LOCAL).profile().providerName).toBeNull();
});

it("says which efforts each model takes", async () => {
  const options = (reasoning: boolean | undefined, reasoning_options?: unknown) => ({ reasoning, reasoning_options });
  serve({
    ...document,
    openrouter: {
      ...document.openrouter,
      models: {
        levels: options(true, [{ type: "toggle" }, { type: "effort", values: ["low", "high", null] }]),
        toggle: options(true, [{ type: "toggle" }]),
        plain: options(false),
        unknown: options(true),
      },
    },
  });
  await chat("levels", OPENROUTER).refreshProfile();
  const efforts = (model: string) => chat(model, OPENROUTER).profile().efforts;
  expect(["levels", "toggle", "plain", "unknown", "unlisted"].map(efforts)).toEqual([["low", "high"], [], [], null, null]);
});

it("knows the efforts of the bundled models, and accepts each of them", () => {
  const known = chat(MODEL).models().filter(({ efforts }) => efforts?.length);
  expect(known.length).toBeGreaterThan(0);
  for (const { modelId, efforts } of known)
    for (const level of efforts!) expect(chat(modelId).effortOptions(level, {})).toEqual({ reasoning: { effort: level } });
});

it("returns an empty profile and only the selected model for unmatched endpoints", async () => {
  serve();
  const model = chat("llama3", LOCAL);
  await model.refreshProfile();
  expect(model.profile().metadata.completeness).toBe("unavailable");
  expect(model.models().map((profile) => profile.modelId)).toEqual(["llama3"]);
});

it("shares one download across concurrent refreshes and connections", async () => {
  serve();
  const openai = chat(MODEL),
    router = chat("vendor/one", OPENROUTER);
  await Promise.all([openai.refreshProfile(), router.refreshProfile()]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(openai.profile().contextWindow).toBe(111);
  expect(router.profile().contextWindow).toBe(222);
  expect(chat(MODEL).profile().name).toBe("GPT fixture");
});

it.each([
  ["a network error", () => fetchMock.mockRejectedValue(new TypeError("offline"))],
  ["a server error", () => serve({}, 500)],
  ["an empty array", () => serve([])],
  ["an oversized body", () => serve(JSON.stringify(document) + " ".repeat(MAX_BODY_BYTES))],
  ["an OpenAI provider without models", () => serve({ ...document, openai: { models: [] } })],
  ["a document without OpenAI", () => serve({ other: { models: {} } })],
  ["OpenAI models as an array", () => serve({ openai: { models: Object.values(document.openai.models) } })],
])("keeps previous data and marks it stale after %s", async (_, fail) => {
  const model = chat(MODEL);
  const bundled = model.profile();
  fail();
  await expect(model.refreshProfile()).resolves.toBeDefined();
  expect(model.profile()).toMatchObject({
    contextWindow: bundled.contextWindow,
    metadata: { freshness: "stale", fetchedAt: bundled.metadata.fetchedAt },
  });
  expect(model.models().every((profile) => profile.metadata.freshness === "stale")).toBe(true);
  serve();
  await model.refreshProfile();
  expect(model.profile()).toMatchObject({ contextWindow: 111, metadata: { freshness: "fresh" } });
});

it.each([
  ["string rates", { input: "1.25", output: "2" }],
  ["a string", "free"],
  ["an array", [1, 2]],
])("gives an empty profile when limits are strings and the cost is %s", async (_, cost) => {
  serve({
    ...document,
    openrouter: {
      ...document.openrouter,
      models: { "vendor/strings": { limit: { context: "111", input: "100", output: "11" }, cost } },
    },
  });
  const model = chat("vendor/strings", OPENROUTER);
  await model.refreshProfile();
  expect(model.profile()).toMatchObject({
    contextWindow: null,
    pricing: null,
    metadata: { completeness: "unavailable", freshness: "unknown" },
  });
});

it("keeps pricing that has only tiers", async () => {
  serve({
    ...document,
    openrouter: {
      ...document.openrouter,
      models: { "vendor/tiers": { name: "Tiers", cost: { context_over_200k: { input: 2 } } } },
    },
  });
  const model = chat("vendor/tiers", OPENROUTER);
  await model.refreshProfile();
  expect(model.profile().pricing).toMatchObject({ type: "tiered", input: null, tiers: [{ rates: { input: 2 } }] });
  expect(model.profile().metadata.completeness).toBe("partial");
});

it("keeps the pricing of a free model", async () => {
  serve({
    ...document,
    openrouter: {
      ...document.openrouter,
      models: { "vendor/free": { name: "Free", cost: { input: 0, output: 0 } } },
    },
  });
  const model = chat("vendor/free", OPENROUTER);
  await model.refreshProfile();
  expect(model.profile().pricing).toMatchObject({ type: "flat", input: 0, output: 0 });
});

it("never falls back to bundled data after a successful download", async () => {
  const model = chat(MODEL);
  serve();
  await model.refreshProfile();
  const downloaded = model.profile().metadata.fetchedAt;
  serve({}, 500);
  await model.refreshProfile();
  expect(model.profile()).toMatchObject({
    name: "GPT fixture",
    metadata: { freshness: "stale", fetchedAt: downloaded },
  });
});

it("resolves without a request when the signal is already aborted", async () => {
  const rejections: unknown[] = [];
  const listener = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", listener);
  try {
    serve();
    await expect(
      chat(MODEL).refreshProfile({ signal: AbortSignal.abort() }),
    ).resolves.toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(rejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

it("keeps base URL credentials out of profiles and connection identity", () => {
  const model = chat(MODEL, "https://gateway.example.test/v1?token=secret");
  expect(JSON.stringify(model.profile())).not.toContain("secret");
  expect(JSON.stringify(model.models())).not.toContain("secret");
  expect(model.connection?.endpoint).not.toContain("secret");
});

it("stops reading a body without content-length once it passes the limit", async () => {
  const model = chat(MODEL);
  const bundled = model.profile();
  const state = endless();
  await model.refreshProfile();
  expect(model.profile()).toMatchObject({
    contextWindow: bundled.contextWindow,
    metadata: { freshness: "stale", fetchedAt: bundled.metadata.fetchedAt },
  });
  expect(state.cancelled).toBe(true);
  expect(state.pulls).toBeLessThanOrEqual(MAX_BODY_BYTES / (1024 * 1024) + 2);
});

it.each([
  ["a server error", { status: 500 }],
  ["an oversized content-length", { headers: { "content-length": String(MAX_BODY_BYTES + 1) } }],
])("releases the body without reading it after %s", async (_, init) => {
  const model = chat(MODEL);
  const state = endless(init);
  await model.refreshProfile();
  expect(model.profile().metadata.freshness).toBe("stale");
  expect(state.cancelled).toBe(true);
  expect(state.pulls).toBeLessThanOrEqual(1);
});
