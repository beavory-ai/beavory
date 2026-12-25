---
title: Tool errors
description: "Decide what the model sees when a tool fails, and retry dropped connections."
---

# Tool errors

A tool that fails does not end the run. The model reads the error and can try something else, so what you put in that error matters.

## Handle errors

Decide for each failure whether the model should work around it or whether the run should stop.

```ts
const getOrder = defineTool({
  name: "get_order",
  description: "Look up an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }, { signal }) => {
    const order = await orders.find(orderId, { signal }); // orders is your data access
    if (!order) return `No order ${orderId} exists. Ask the customer to check the number.`;
    return order;
  },
});
```

- **Return a string** when the problem is expected and the model can act on it, as above for an unknown order number. To the model this is an ordinary result, and the call counts as succeeded.
- **Throw** for an unexpected failure. The model receives `Tool failed: <message>` and the execution continues, so the model can try another approach or tell the user. The call has status `"failed"`, and the `tool.end` event and the tool execution record keep the full error, with `source: "tool"` and the tool name.

The model reads the thrown message word for word. Keep secrets, connection strings and internal hostnames out of it; throw a new error with a short message and log the original yourself.

Every failure below goes back to the model, and the execution continues:

| Failure | The model receives |
| --- | --- |
| The arguments don't match `inputSchema` | `Tool failed:` and the Zod issues |
| The model calls a tool name that isn't registered | `Tool failed: No registered tool executor` |
| `execute` or `resume` throws | `Tool failed: <message>` |
| An effect run by `execute` with `context.effects.execute()` throws | `Tool failed: <message>` |
| The result doesn't match `outputSchema` | `Tool failed: <InvalidData message>` |
| The result is `undefined` or holds U+0000 | `Tool failed: <InvalidToolResult message>` |
| A `tool.before` hook denies the call | The hook's reason, or `Tool denied` |

A few failures are not the tool's problem, so they don't go to the model: a `BeavoryError` whose `source` is `"provider"`, `"plugin"` or `"storage"`, storage and ownership errors such as `StorageUnavailable`, and an effect whose outcome is unknown (`RecoveryRequired`). These end the whole execution. See [Handle a failed execution](../errors-and-retries.md#handle-a-failed-execution) for how `generate()` and `stream()` report it.

### Retry connection failures

A dropped connection or a timeout often succeeds on a second try. Add `retry` and Beavory calls `execute` again before the model ever sees the failure:

```ts
const fetchPrice = defineTool({
  name: "fetch_price",
  description: "Fetch the latest price for a product.",
  inputSchema: z.object({ sku: z.string() }),
  retry: { maxRetries: 2, delayMs: 300 },
  execute: ({ sku }, { signal }) => prices.get(sku, { signal }), // prices is your HTTP client
});
```

`maxRetries` counts extra attempts, so `2` allows three runs in total. `delayMs` is the wait between attempts and defaults to 250 ms.

Only network failures are retried: an error, or an error up to 16 levels deep in its `cause` chain, named `TimeoutError` or with a Node.js network code such as `ECONNRESET`, `ECONNREFUSED` or `ETIMEDOUT`. The full list is in the [defineTool reference](../../../reference/define-tool.md#errors-and-retries). An HTTP error response that your code turns into an exception is not retried, because the server answered; neither is an `AbortError` or a cancelled execution. Retries happen inside one call: the stream shows one `tool.start` and one `tool.end` however many attempts it took. `retry` doesn't apply to `resume`.
