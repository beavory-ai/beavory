---
title: Messages
description: Message classes, content parts and MessageCodec, the JSON form used for input, history and storage.
---

# Messages

Beavory messages are immutable objects with a role, content parts and optional metadata. `HumanMessage`, `SystemMessage`, `AssistantMessage` and `ToolMessage` extend the abstract `Message` class. Every `Message` also satisfies `MessageData`, the plain JSON form used for input, history and storage.

## Usage example

```ts
import { AssistantMessage, HumanMessage, MessageCodec } from "@beavory/core";

const question = new HumanMessage([
  { type: "text", text: "What is in this image?" },
  { type: "image", mediaType: "image/png", data: base64Png },
]);

const result = await agent.generate([
  new HumanMessage("My name is Alex."),
  new AssistantMessage("Nice to meet you, Alex."),
  question,
]);

const data = MessageCodec.encode(question); // plain JSON
const restored = MessageCodec.decode(JSON.parse(JSON.stringify(data)));
```

## Constructors

```ts
new HumanMessage(content: string | readonly ContentPart[], options?: MessageOptions)
new SystemMessage(content: string | readonly ContentPart[], options?: MessageOptions)
new AssistantMessage(content: string | readonly ContentPart[], options?: MessageOptions)
new ToolMessage(content: string | readonly ContentPart[], options?: MessageOptions & { toolCallId?: string })
```

A string becomes one `text` part. Content is validated and frozen; an invalid part, an empty `id` or an empty `toolCallId` throws `InvalidMessage`.

### MessageOptions

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | generated | Message ID. |
| `metadata` | `JsonObject` | | Application data. |
| `providerState` | `JsonValue` | | Opaque data a provider adapter needs to continue a conversation. |

### ToolMessage

A tool result. `toolCallId` links it to the `tool-call` part it answers. A tool's `execute` leaves it unset; Beavory binds it. A `ToolMessage` in agent input or history needs a `toolCallId`.

## Message properties

| Name | Type | Description |
| --- | --- | --- |
| `schemaVersion` | `1` | Serialization version. |
| `id` | `string` | Message ID. |
| `role` | `"user" \| "system" \| "assistant" \| "tool"` | `MessageRole`. `HumanMessage` has role `"user"`. |
| `content` | `readonly ContentPart[]` | Content parts. |
| `metadata` | `JsonObject \| undefined` | Application data. |
| `providerState` | `JsonValue \| undefined` | Provider continuation data. |
| `toolCallId` | `string \| undefined` | Set on tool messages. |

Use `instanceof` to tell classes apart, or check `role` on `MessageData`.

## Content parts

`ContentPart` is a union. Every part can carry `metadata?: JsonObject`.

| `type` | Fields | Description |
| --- | --- | --- |
| `"text"` | `text: string` | Plain text. |
| `"reasoning"` | `text: string`, `providerState?: JsonValue` | Model reasoning, as exposed by the provider. |
| `"tool-call"` | `toolCallId: string`, `toolName: string`, `arguments: JsonObject` | A tool call requested by the model. |
| `"image"`, `"audio"`, `"file"` | `mediaType: string`, `data: string` | Media. `data` is a string such as base64 content. |
| `"data"` | `data: JsonValue` | Structured JSON, used for JSON tool results. |

`normalizeContent(content)` validates content (string or parts) and returns frozen parts.

## MessageData

```ts
interface MessageData {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly role: MessageRole;
  readonly content: readonly ContentPart[];
  readonly metadata?: JsonObject;
  readonly providerState?: JsonValue;
  readonly toolCallId?: string;
}
```

Agent input, `StreamOutcome.messages` and `RuntimeState` messages use `MessageData`. `thread.getHistory()` returns `Message` instances.

## MessageCodec

```ts
MessageCodec.encode(message: Message): MessageData
MessageCodec.decode(data: unknown): Message
```

`encode` returns a frozen plain object without undefined fields. `decode` validates JSON and returns the matching class. It throws `SchemaIncompatible` for a `schemaVersion` other than `1`, and `InvalidMessage` for any other malformed message: an unknown role, invalid content, a missing `id` or a tool message without `toolCallId`.

## Related

- [Agent](agent.md)
- [defineTool](define-tool.md)
- [Thread](thread.md)
- [Streaming guide](../docs/agents/streaming.md)
