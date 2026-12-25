---
title: Effects
description: "Run outside work, such as a charge or a deploy, only once."
---

# Effects

A hook can run again after a crash. That is fine for a counter, but not for a payment.

## Run outside work once

A tool or hook that charges a card or starts a deploy must not do it twice if the process restarts halfway. Register the work as an effect with `defineEffect()` and run it with `context.effects.execute(definition, input, { key })`. Beavory saves that it started, saves the result in the Thread's checkpoints, and returns the saved result for the same key instead of running again, in this stream or any later one on the same Thread. Keys are once per Thread: to avoid duplicates across Threads, pass `key` or `operationId` to the external service as its own idempotency key. If it cannot know whether the work finished, it asks your `reconcile` function. The [Plugin reference](../../reference/plugin.md#effects) shows a complete deploy plugin.
