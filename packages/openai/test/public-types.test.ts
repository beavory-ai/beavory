import { it, expect, expectTypeOf } from "vitest";
import {
  Agent,
  type ModelOptionsFor,
  type Session,
  type ModelAdapter,
  type ModelChunk,
  type ModelRequest,
} from "@beavory/core";
import { OpenAIChat, OpenAIEmbedding, OpenAIReranker, type OpenAIChatOptions, type OpenAIEmbeddingOptions, type OpenAIModelOptions } from "../src/index.js";
import type { EmbeddingModel, Content, Chunk, Reranker } from "@beavory/rag";

if (false) {
  const configuration: OpenAIEmbeddingOptions = {
    apiKey: "test", model: "fixture", dimensions: 1024, encoding_format: "base64",
    baseURL: "https://embedding.test/v1", defaultHeaders: { "x-custom": "value" },
    timeout: 30000, maxRetries: 2,
  };
  const model: EmbeddingModel = new OpenAIEmbedding(configuration);
  const reranker: Reranker = new OpenAIReranker({ endpoint: "https://rerank.test", apiKey: "test", model: "fixture" });
  const { signal } = new AbortController();
  model.embedDocuments(["one"], { signal });
  model.embedQuery("query", { signal });
  reranker.rerank("query", ["one"], { topK: 1, signal });
  const documents: Promise<number[][]> = model.embedDocuments(["one", "two"] as const);
  const query: Promise<number[]> = model.embedQuery("query");
  const contents: Content[] = [{ text: "page content", format: "text", metadata: {} }];
  const chunks: Chunk[] = [{ ...contents[0]!, position: { contentIndex: 0, start: 0, end: 12 } }];
  const native = new OpenAIEmbedding(configuration);
  native.embedDocuments(contents);
  native.embedDocuments(chunks);
  native.embedDocuments(["raw", ...contents, ...chunks]);
  // @ts-expect-error document objects require string text
  native.embedDocuments([{ text: 1 }]);
  // @ts-expect-error the model is required
  new OpenAIEmbedding({ apiKey: "test" });
  // @ts-expect-error input belongs to the methods
  new OpenAIEmbedding({ model: "fixture", input: "text" });
  // @ts-expect-error chat request options are not embedding options
  new OpenAIEmbedding({ model: "fixture", temperature: 0.3 });
  // @ts-expect-error OpenAI embeddings have no input_type
  new OpenAIEmbedding({ model: "fixture", input_type: "search_query" });
  // @ts-expect-error encoding_format follows the native SDK union
  new OpenAIEmbedding({ model: "fixture", encoding_format: "invalid" });
  void documents;
  void query;
}

class OtherModel implements ModelAdapter {
  readonly ref = { providerId: "other", modelId: "test" };
  readonly options: { max_tokens?: number; temperature?: number } = {};
  validate(_request: ModelRequest) { }
  async *stream(): AsyncIterable<ModelChunk> { }
}

it("infers native model options for defaults, model-ID overrides and other adapters", () => {
  const model = new OpenAIChat({ apiKey: "test", model: "fixture" });
  const agent = new Agent({ id: "test", model });
  expect(agent.getModel()).toBe(model);
  if (false) {
    const configuration: OpenAIChatOptions = {
      api: "chat-completions",
      apiKey: "test",
      model: "fixture",
      reasoning_effort: "high",
    };
    new OpenAIChat(configuration);
    const chat = new OpenAIChat({
      api: "chat-completions",
      apiKey: "test",
      model: "fixture",
      reasoning_effort: "high",
      max_tokens: 100,
    });
    const chatAgent = new Agent({ id: "chat", model: chat });
    chatAgent.stream("hi", {
      modelOptions: { reasoning_effort: "low", max_completion_tokens: 100 },
    });
    agent.generate("hi", { model: chat, modelOptions: { max_tokens: 100 } });
    // @ts-expect-error Chat request fields are not Responses fields
    chatAgent.stream("hi", { modelOptions: { max_output_tokens: 100 } });
    new OpenAIChat({
      api: "chat-completions",
      apiKey: "test",
      model: "fixture",
      // @ts-expect-error Responses reasoning is not Chat reasoning_effort
      reasoning: { effort: "high" },
    });
    // @ts-expect-error API belongs to the connection, not execution request overrides
    chatAgent.stream("hi", { modelOptions: { api: "responses" } });
    new OpenAIChat({
      api: "chat-completions",
      apiKey: "test",
      model: "fixture",
      // @ts-expect-error Only one choice can be consumed by an Agent loop
      n: 2,
    });
    agent.stream("hi", {
      modelOptions: {
        reasoning: { effort: "low" },
        text: { verbosity: "low" },
      },
    });
    agent.generate("hi", {
      model: "another",
      modelOptions: { max_output_tokens: 100 },
    });
    // @ts-expect-error SDK reasoning effort has a specific union
    agent.stream("hi", { modelOptions: { reasoning: { effort: "invalid" } } });
    // @ts-expect-error Connection fields do not belong to request options
    agent.stream("hi", { modelOptions: { baseURL: "https://other.test" } });
    // @ts-expect-error Runtime-owned input is not a model option
    agent.stream("hi", { modelOptions: { input: "bypass" } });
    agent.generate("hi", {
      model: new OtherModel(),
      modelOptions: { max_tokens: 100 },
    });
    agent.stream("hi", {
      model: new OtherModel(),
      // @ts-expect-error Model override determines the option type, not the Agent default
      modelOptions: { max_output_tokens: 100 },
    });
    // @ts-expect-error model is required by the Agent constructor
    new Agent({ id: "missing" });
    // @ts-expect-error Provider input is derived by Agent
    new OpenAIChat({ apiKey: "test", model: "fixture", input: "bypass" });
    new OpenAIChat({
      apiKey: "test",
      model: "fixture",
      // @ts-expect-error Provider-managed compaction requires a supported continuity codec
      context_management: [{ type: "compaction" }],
    });
  }
});

it("types the options of an openai/ model id with the Responses options", () => {
  expectTypeOf<ModelOptionsFor<"openai/gpt-x">>().toEqualTypeOf<Partial<OpenAIModelOptions>>();
  const agent = new Agent({ id: "by-id", model: new OtherModel() });
  if (false) {
    agent.generate("hi", { model: "openai/gpt-x", modelOptions: { max_output_tokens: 100 } });
    // @ts-expect-error Chat Completions max_tokens is not a Responses option
    agent.generate("hi", { model: "openai/gpt-x", modelOptions: { max_tokens: 100 } });
  }
});

it("types Session call options by the selected provider", () => {
  const typed = async (session: Session) => {
    await session.followUp("hi", { model: "openai/gpt-x", modelOptions: { max_output_tokens: 100 } });
    // @ts-expect-error Chat Completions max_tokens is not a Responses option
    await session.followUp("hi", { model: "openai/gpt-x", modelOptions: { max_tokens: 100 } });
    await session.resume({ interrupt: { id: "i" }, value: true, model: "openai/gpt-x", modelOptions: { max_output_tokens: 1 } });
    // @ts-expect-error Chat Completions max_tokens is not a Responses option
    await session.resume({ interrupt: { id: "i" }, value: true, model: "openai/gpt-x", modelOptions: { max_tokens: 1 } });
    await session.recover({ streamId: "s", model: "openai/gpt-x", modelOptions: { max_output_tokens: 1 } });
    // @ts-expect-error Chat Completions max_tokens is not a Responses option
    await session.recover({ streamId: "s", model: "openai/gpt-x", modelOptions: { max_tokens: 1 } });
    // Without a model, the Session's selected model is unknown to the types: JSON options.
    await session.followUp("hi", { modelOptions: { max_tokens: 1 } });
  };
  void typed;
});
