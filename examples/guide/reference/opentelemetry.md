---
title: OpenTelemetry
description: OpenTelemetryPlugin, its OTLP, Langfuse and Laminar adapters and trace attributes, from @beavory/opentelemetry.
---

# OpenTelemetry

`@beavory/opentelemetry` exports runs as traces. This page lists the API; see the [OpenTelemetry guide](../integrations/opentelemetry.md) for examples.

## Usage example

```ts
import { LangfuseAdapter, OpenTelemetryPlugin } from "@beavory/opentelemetry";

const tracing = new OpenTelemetryPlugin({ serviceName: "my-app", adapters: [new LangfuseAdapter()] });
```

Pass it in the Controller's `plugins`, and await `controller.dispose()` before exit so buffered spans are sent.

## new OpenTelemetryPlugin()

```ts
new OpenTelemetryPlugin(options: OpenTelemetryOptions)
```

| `OpenTelemetryOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `adapters` (required) | `readonly TraceAdapter[]` | | Destinations, at least one. All receive the same trace and span IDs. |
| `realtime` | `boolean` | `false` | `true` exports each span when it completes instead of in batches. |
| `serviceName` | `string` | none | The `service.name` resource attribute. |
| `traceName` | `string` | the Agent ID, plus the Thread ID for Session calls | Name of every trace. |
| `tags` | `readonly string[]` | none | Tags on every observation. |
| `content` | `boolean` | `true` | `false` leaves out prompts, messages, request options, tool arguments and tool results. |

## new OTLPAdapter()

```ts
new OTLPAdapter(options?: OTLPOptions)
```

Sends OTLP/HTTP JSON to an OpenTelemetry Collector or any compatible receiver.

| `OTLPOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `endpoint` | `string` | the SDK's `OTEL_EXPORTER_OTLP_*` variables, else `localhost:4318` | Full trace URL, including `/v1/traces`. |
| `headers` | `Readonly<Record<string, string>>` | none | Request headers, for example for authentication. |

Extend it and override the protected `mapSpan(span)` to change spans for one receiver.

## new LangfuseAdapter()

```ts
new LangfuseAdapter(options?: LangfuseOptions)
```

| `LangfuseOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `publicKey`, `secretKey` | `string` | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Both are required, here or in the environment. |
| `baseURL` | `string` | `LANGFUSE_BASE_URL`, else EU Cloud | Another region or a self-hosted server. |
| `prompt` | `{ name: string; version: number }` | none | Links generations to an existing Langfuse prompt. |

## new LaminarAdapter()

```ts
new LaminarAdapter(options?: LaminarOptions)
```

| `LaminarOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `apiKey` | `string` | `LMNR_PROJECT_API_KEY` | Project key. Required, here or in the environment. |
| `endpoint` | `string` | `LMNR_BASE_URL` plus `/v1/traces`, else Laminar Cloud | Full trace URL. |

## TraceAdapter

Implement this interface to export somewhere else.

### createExporter()

```ts
createExporter(): SpanExporter
```

Returns the OpenTelemetry `SpanExporter` that receives the plugin's spans.

## TRACE_ATTRIBUTE

The keys of Beavory's own span attributes, for custom mappings. The standard `gen_ai.*` attributes are set too.

| Key | Attribute |
| --- | --- |
| `OBSERVATION_TYPE` | `beavory.observation.type`: `agent`, `span`, `generation` or `tool` |
| `INPUT`, `OUTPUT` | `beavory.input`, `beavory.output` |
| `USAGE` | `beavory.usage` |
| `MODEL_PARAMETERS` | `beavory.model.parameters` |
| `COMPLETION_START_TIME` | `beavory.completion_start_time` |
| `LEVEL`, `STATUS_MESSAGE` | `beavory.level`, `beavory.status_message` |
| `INSTRUCTIONS` | `beavory.instructions` |
| `TRACE_NAME`, `TRACE_TAGS` | `beavory.trace.name`, `beavory.trace.tags` |
| `METADATA_PREFIX` | `beavory.metadata.`, followed by the metadata key |

## Related

- [OpenTelemetry guide](../integrations/opentelemetry.md)
- [Events and hooks](events-and-hooks.md)
