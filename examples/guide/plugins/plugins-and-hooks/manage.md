---
title: Attach and test plugins
description: "Add or remove plugins on a running Controller, and test them without a model."
---

# Attach and test plugins

Plugins can change while your application runs, and you can test one without an API key.

## Add and remove plugins while running

On an initialized Controller you can change plugins without rebuilding it:

```ts
await controller.plugins.detach("read-only");
await controller.plugins.attach(readOnly);
```

`attach()` runs `setup()` and `detach()` runs the cleanups. New executions see the change; running ones keep the plugins they started with, and a detached plugin's cleanups wait for them. The plugin that registered the storage backend cannot be detached while the Controller is ready.

## Test a plugin

Pass a `MockModel` from `@beavory/core/testing` as your Agent's model, as the [quickstart](index.md#quickstart) does. It runs without an API key, so you can assert what the model received (`model.calls`) and what the run returned. See [Reference: Testing](../../reference/testing.md).
