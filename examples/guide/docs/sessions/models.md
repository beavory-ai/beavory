---
title: Session model
description: "Switch the model of one conversation, and set its reasoning effort."
---

# Session model

Each conversation can use its own model. The choice is saved with the Session, so it is still there after a restart.

## Choose the model for a session

Each Session remembers its own selected model, starting with the Agent's model or the `model` you pass to `createSession()`. Changing it affects only this Session and only future input:

```ts
console.log(session.model.get());  // "openai/gpt-4.1": providerId/modelId
console.log(session.model.name()); // "gpt-4.1"
console.log(session.model.list().map(model => model.id)); // the selected model, then the others on its connection
console.log(session.model.info().options);                // options stored with the selection

await session.model.switch("gpt-4.1-mini");     // same provider and connection
await session.model.setEffort("low");           // provider-specific effort mapping
```

- A bare model ID keeps the current provider, connection and credentials. A full `providerId/modelId` from `model.list()` switches to another registered provider.
- `switch(model, modelOptions)` applies the destination's default options plus yours, replacing overrides from earlier switches. Connection settings such as `apiKey` are not allowed and throw `UnsupportedOption`.
- `setEffort(level)` maps a level such as `"low"` or `"high"` to the provider's options. A provider without an effort mapping throws `UnsupportedOption`.
- The selection is saved with the Session, so a restored Session keeps it. Input already queued keeps the model it was queued with, and a paused answer resumes with the model it started with unless you pass `model` to `resume()`.
- A switch that changes nothing does nothing. A real change emits `session.model.changed`, and a `session.model.before-change` hook can veto it with `OperationDenied`, for example to keep free-tier users off an expensive model.

To use another model for a single call without changing the Session, call the Agent directly; see [Change the model for one call](../agents/models.md#change-the-model-for-one-call).
