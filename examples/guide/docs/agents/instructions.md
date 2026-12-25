---
title: Instructions
description: "Tell the Agent who it is and how to use its tools, as one text or as ordered sections."
---

# Instructions

`instructions` is the system prompt: the text the model reads before every request. Start with a string. Move to named sections when several parts of your code, or plugins, add to it.

## Write instructions

`instructions` is the system prompt: what the model reads before every request in every execution. Use it to say who the Agent is, what it should and shouldn't do, and how to use its tools:

```ts
const support = new Agent({
  id: "support",
  model,
  instructions: [
    "You answer customer questions about orders for an online bookshop.",
    "Always check an order with get_order before you say anything about its status.",
    "If get_order finds no order, ask the customer to check the number. Never guess.",
    "You can't issue refunds. Offer to open a ticket instead.",
    "Answer in two or three sentences.",
  ].join("\n"),
  tools: { get_order: getOrder },
});
```

Instructions and tool descriptions work together. The tool's `description` says what one tool does and what it returns; the instructions say when to prefer one tool over another and what to do with the results. Keep facts that change per request, such as the user's name or today's date, out of the Agent's `instructions`: put them in the message, or add them per request from a plugin.

When several parts of your code, or plugins, contribute to the prompt, build it from ordered sections with `buildInstruction()`. Putting stable sections first also lets providers cache the start of the prompt. See [Build instructions from sections](#build-instructions-from-sections).

## Build instructions from sections

For a short prompt, pass a string as `instructions`. When different parts of your code, or plugins, add instructions, build named sections instead:

```ts
import { Agent, buildInstruction } from "@beavory/core";

const agent = new Agent({
  id: "support",
  model,
  instructions: buildInstruction([
    { id: "role", order: 0, content: "You answer billing questions for Acme Cloud." },
    { id: "policy", order: 10, content: "Never promise a refund. Offer to open a ticket instead." },
    { id: "style", order: 20, content: "Explain unfamiliar terms simply." },
  ]),
});
```

- Sections are sorted by `order`, lowest first; an omitted `order` counts as 0, and section IDs break ties. The array order doesn't matter.
- Section IDs must be unique, `content` must be a string and `order` a finite number; otherwise `buildInstruction()` throws `InvalidConfiguration`.
- The provider receives one text. `@beavory/openai` joins the sections with a blank line between them, as the Responses API `instructions` or one leading system message for Chat Completions. IDs and orders are never sent.
- A plugin adds its own section from a `context.prepare` hook, at any position, without editing yours; see [Plugins and hooks](../../plugins/plugins-and-hooks/index.md). A string `instructions` becomes one section with the ID `default` and order 0, so plugins can still place theirs before or after it.
- A Session's Thread can carry its own instructions too. They are merged with the Agent's sections by the same `order` rule; at equal order the Agent's come first.

Put sections that rarely change first and sections that change per request, such as today's date, last. Providers that cache the start of a prompt can then reuse the cached part across requests. `agent.getInstructions()` returns the Agent's sections, before any plugin changes.
