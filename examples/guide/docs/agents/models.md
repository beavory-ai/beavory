---
title: Models
description: "Choose the Agent's model, and use another model or other options for one call."
---

# Models

An Agent sends its requests to one model by default. You choose it when you create the Agent, and any call can use another one.

## Choose a model

`model` is an instance of a model adapter. `@beavory/openai` provides `OpenAIChat`, which uses the OpenAI Responses API by default:

```ts
import { OpenAIChat } from "@beavory/openai";

const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
  max_output_tokens: 2048,
});
```

- **Other providers with an OpenAI-compatible API**, such as gateways or local servers, use `api: "chat-completions"` with their `baseURL`. Provider options such as `max_output_tokens` or `reasoning` go in the constructor; Beavory adds none of its own. See the [OpenAI integration](../../integrations/openai.md).
- **A different model for one call**, such as a cheaper one for short questions, is an option of `generate()` and `stream()`; see [Change the model for one call](#change-the-model-for-one-call).
- **Model references.** In a [Controller](../controller/index.md), `model` can also be a reference such as `{ providerId: "openai", modelId: "..." }`, resolved by a provider plugin. A standalone Agent needs an instance; a reference without a Controller fails with `MissingProvider`.
- **Tests.** Pass a `MockModel` from `@beavory/core/testing` as your Agent's model; it plays the text and tool calls you script, so tests need no API key; see [Reference: Testing](../../reference/testing.md).

Choose a model that is good at tool calling. A model that writes poor tool arguments wastes turns on validation errors.

## Change the model for one call

The second argument of `generate()` and `stream()` can switch the model or its provider options for that execution only:

```ts
const summary = await agent.generate("Summarize this 40-page report.", {
  model: "another-model-id",
  modelOptions: { max_output_tokens: 1024 },
});
if (summary.status === "failed") console.error(summary.error?.message); // for example, an unknown model ID
```

- **A string `model`** is `"modelId"`, on the same connection: the same endpoint, API key and headers, or `"providerId/modelId"`, which names a provider. The first segment is the provider id; a model id that itself contains `/` is written after it, e.g. `openai/vendor/model`. `OpenAIChat` supports a model ID on its connection; an adapter without `withModel()` throws `UnsupportedModelSelection`. Another provider needs a [Controller](../controller/index.md) that registers it; a standalone Agent throws `InvalidConfiguration`, naming the provider it read.
- **A model instance**, such as another `OpenAIChat`, uses its own connection, so it can point at a different endpoint or account.
- **`modelOptions`** are provider options, typed by the selected model: an adapter's own options, or for a `"providerId/modelId"` string the provider's [`ModelOptionsMap`](../../reference/model-provider.md#modeloptionsmap) entry (`@beavory/openai` declares `openai`); a bare model ID or an undeclared provider takes any JSON. For example `max_output_tokens` or `reasoning` for the OpenAI Responses API, `max_completion_tokens` for Chat Completions. They are merged over the options you gave the model's constructor, top-level key by key. A nested object such as `reasoning` replaces the constructor's value whole; nothing is deep-merged. A key set to `undefined` is ignored, so it can't remove a constructor option.

`agent.getModel()` keeps returning the Agent's default. In a [Controller](../controller/index.md), a `model` can also be a reference such as `{ providerId: "openai", modelId: "..." }` that the Controller's providers resolve.
