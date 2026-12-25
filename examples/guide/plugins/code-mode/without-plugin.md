---
title: Use without the plugin
description: "Add the `codemode` tool to one Agent yourself."
---

# Use without the plugin

You don't need a Controller for Code Mode. Create the tool and give it to your Agent.

## Create the tool

`createRunCode()` builds the same `codemode` tool for an Agent without a Controller plugin. It takes the same options:

```ts
import { Agent } from "@beavory/core";
import { createRunCode } from "@beavory/code-mode";

const runCode = createRunCode({ tools: { calendar: [listEvents, createEvent] } });
const agent = new Agent({ id: "assistant", model, tools: { codemode: runCode } });
```

It cannot pause: calls are never stored, so there is nothing to replay. `requireApproval` throws `InvalidConfiguration`, and a call to a tool that suspends rejects inside the script. A `sandbox` passed here is started on the first run instead of at initialization. `createRunCode()` returns a plain `Tool`, so an Agent without a `contextSchema` takes it; registered as `codemode`, its events and state still get the `ToolMap` types above.
