---
title: Control the loop
description: "Run another turn, stop a run, retry a model call or choose the model."
---

# Control the loop

The Agent normally decides when it is done. A plugin can overrule it.

## Loop hooks

### Run another turn or stop with turn.decision

After every turn, `turn.decision` receives `{ turnId, hadTools }`. By default the run continues when the model called tools and completes when it did not. `TurnDecision.continue()` forces another turn even without tool calls, for example to make the model check its own answer. `TurnDecision.stop(reason)` ends the execution as `"stopped"`. Agent `limits` (`maxTurns`, `maxModelAttempts`, `maxToolCalls`) still apply and end the execution as `"stopped"` when reached.

### Retry failed model calls with model.recover

When a model call fails, `model.recover` receives `{ attemptId, error }`. Return `{ decision: "retry" }` to call the model again, `{ decision: "deny" }` or nothing to let the error fail the execution:

```ts
import { model, type Plugin } from "@beavory/core";

const MAX_RETRIES = 2;
const HTTP_TOO_MANY_REQUESTS = 429;

const retryRateLimits: Plugin = {
  id: "retry-rate-limits",
  setup(beavory) {
    const retries = new Map<string, number>();
    beavory.hook(model.recover, event => {
      const { error } = event.payload;
      const count = (retries.get(event.streamId!) ?? 0) + 1;
      retries.set(event.streamId!, count);
      if (error.source === "provider" && error.details?.status === HTTP_TOO_MANY_REQUESTS && count <= MAX_RETRIES)
        return { decision: "retry" };
    });
  },
};
```

Decide from `error.code`, `error.source` and `error.details` (for an HTTP error from the OpenAI SDK, `details.status` holds the status code); `error.retryable` is `true` for an error with HTTP status 408, 429 or 500 and above, such as an OpenAI SDK error, and for an error that sets `retryable` itself (see [ErrorInfo](../../reference/errors.md#errorinfo)). Every retry counts against `maxModelAttempts`. Wait before retrying yourself if the provider needs it.

### Choose the model with model.select

`model.select` runs before each model request with `{ model }`, the model the execution would use. Return `{ decision: "select", model: { providerId, modelId } }` to use another model from a provider registered on the Controller, for example a cheaper model for short follow-up turns. The selected model becomes the execution's model from that request on: `context.prepare` sees it, and later `model.select` calls receive it as `model`.
