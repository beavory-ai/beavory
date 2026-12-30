---
title: OpenTelemetry
description: Send Agent, turn, model and tool traces to Langfuse, Laminar or an OTLP collector with @beavory/opentelemetry.
---

# OpenTelemetry

Goal: record each Agent execution as a trace in an observability platform.

Prerequisites: an Agent from the [quick start](../docs/quick-start.md) and an account or collector. See [Plugins and hooks](../plugins/plugins-and-hooks/index.md) for how a plugin attaches to a Controller.

`OpenTelemetryPlugin` exports through OTLP/HTTP JSON. It does not install platform SDKs or instrument unrelated code.

## 1. Install

```npm
npm install @beavory/core @beavory/openai @beavory/opentelemetry
```

## 2. Attach the plugin

Save as `tracing.ts`, and put provider and destination credentials in `.env`:

```ts
import { Agent, Controller, text as textEvents } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";
import { OpenTelemetryPlugin, LangfuseAdapter } from "@beavory/opentelemetry";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [new OpenTelemetryPlugin({
    serviceName: "my-app",
    tags: ["support"],
    adapters: [new LangfuseAdapter({
      publicKey: process.env.LANGFUSE_PUBLIC_KEY,
      secretKey: process.env.LANGFUSE_SECRET_KEY,
      baseURL: process.env.LANGFUSE_BASE_URL,
    })],
  })],
});

try {
  await controller.initialize();
  for await (const event of agent.stream("Introduce yourself.")) {
    if (event.type === textEvents.delta) process.stdout.write(event.payload.delta);
  }
} finally {
  await controller.dispose();
}
```

Initialize the Controller before invoking its Agent. Await `dispose()` before exiting so buffered observations flush. `agent.generate()` is traced the same way.

## 3. Check it works

```sh
node --env-file=.env tracing.ts
```

A new trace with an Agent root appears in your destination, with turn, model attempt and tool spans below it. A killed process can lose buffered spans.

## Choose a destination

Put one or more adapters in `adapters`. Several adapters receive identical trace and span IDs.

```ts
import { OTLPAdapter, LangfuseAdapter, LaminarAdapter } from "@beavory/opentelemetry";

new LangfuseAdapter({ baseURL: "https://cloud.langfuse.com" }); // LANGFUSE_* keys
new LaminarAdapter(); // reads LMNR_PROJECT_API_KEY
new OTLPAdapter({
  endpoint: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!, // include /v1/traces
  headers: { Authorization: process.env.OTEL_AUTHORIZATION! },
});
```

Instantiate only the destinations you use. Langfuse needs both keys and Laminar its project key. `OTLPAdapter` can also read the native `OTEL_EXPORTER_OTLP_*` variables. Set `realtime: true` on the plugin to export each finished observation immediately instead of batching; it applies to every adapter. Set `content: false` to omit prompts, instructions, messages, model request options, tool arguments and tool results from every destination. Spans keep their structure, identity, timing, usage and errors.

## Group Session conversations

Each Agent call or Session follow-up creates its own trace. For Sessions, Langfuse and Laminar group traces by Thread ID; the Session ID stays in metadata. Direct Agent calls have no grouping. Model retries appear as separate generation spans within a turn.

```ts
const session = await controller.createSession();
const threadId = "support-chat";
// With persistent storage the Thread exists after the first run, so switch to it.
if (await session.thread.get(threadId)) await session.thread.switch(threadId);
else await session.thread.create({ id: threadId });

async function ask(text: string): Promise<void> {
  let unsubscribe = () => {};
  const done = new Promise<void>((resolve, reject) => {
    unsubscribe = session.subscribe(event => {
      if (event.type === "stream.end") {
        if (event.payload.status === "completed") resolve();
        else reject(Error(`Execution ended: ${event.payload.status}`));
      }
      if (event.type === "stream.error") reject(Error(event.payload.error.message));
      if (event.type === "stream.suspended") reject(Error("Resume response required"));
    });
  });
  try {
    await session.followUp(text);
    await done;
  } finally {
    unsubscribe();
  }
}

await ask("My name is Alex.");
await ask("What is my name?");
```

`followUp()` acknowledges input and does not wait for the answer, so the helper waits for `stream.end`. The plugin keeps its turn counters in Thread plugin state. Give the Controller a [`storage`](storage.md) to keep the numbering after a restart. Forked Threads start a new sequence, and resume or recovery creates a new trace under the same Stream ID.

## What is exported

Traces use `gen_ai.*` attributes (operation, provider, model, agent, conversation, token usage, tool definitions, messages) plus Beavory-specific JSON under `beavory.input` and `beavory.output`. Unknown token counts stay absent. Destinations compute cost from their own pricing. Export is best effort and never fails the Agent. The plugin uses its own tracer and does not replace the global OpenTelemetry provider.

The `beavory.*` keys are exported as `TRACE_ATTRIBUTE`, so a custom adapter reads them without retyping strings. Install `@opentelemetry/core` and `@opentelemetry/sdk-trace-base` for the exporter types:

```ts
import { ExportResultCode } from "@opentelemetry/core";
import type { SpanExporter } from "@opentelemetry/sdk-trace-base";
import { TRACE_ATTRIBUTE, type TraceAdapter } from "@beavory/opentelemetry";

class ConsoleAdapter implements TraceAdapter {
  createExporter(): SpanExporter {
    return {
      export(spans, done) {
        for (const span of spans) {
          const type = span.attributes[TRACE_ATTRIBUTE.OBSERVATION_TYPE];
          const usage = span.attributes[TRACE_ATTRIBUTE.USAGE]; // JSON string
          console.log(type, span.name, usage ?? "");
        }
        done({ code: ExportResultCode.SUCCESS });
      },
      async shutdown() {},
    };
  }
}
```

Pass `new ConsoleAdapter()` in `adapters` like any other destination. Payload values (`INPUT`, `OUTPUT`, `USAGE`, `MODEL_PARAMETERS`, `INSTRUCTIONS` and each metadata key) are JSON strings. Metadata is one attribute per key under `TRACE_ATTRIBUTE.METADATA_PREFIX`, for example `beavory.metadata.sessionId`. The `gen_ai.*` keys follow the [GenAI conventions](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/) and are not re-exported.

## Next steps

- The [package README](../../../packages/opentelemetry/README.md) lists every constructor option.
- References: [GenAI conventions](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/), [Langfuse OTLP](https://langfuse.com/integrations/native/opentelemetry), [Laminar](https://laminar.sh/article/opentelemetry-for-ai-agents).
