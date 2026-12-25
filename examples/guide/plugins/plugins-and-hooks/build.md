---
title: Build a plugin
description: "Write a real plugin step by step: a file, options, a prompt rule, a limit, an approval and tests."
---

# Build a plugin

You will build a refund policy for a support agent. When it is done, the plugin:

- tells the model the refund rule;
- stops the model after a number of refunds in one conversation;
- asks a manager before a large refund;
- has tests that run without a model or an API key.

Each step adds one part and explains it. The [complete file](#the-complete-plugin) is at the end.

You need a project with an Agent that has an `issue_refund` tool taking `{ orderId, amount }`. To start from nothing, run `npx @beavory/cli new my-agent` and answer yes to the Controller question; see [Create a project](../../docs/cli.md#create-a-project).

### 1. Create the file

A plugin is one file in your project. The CLI writes the empty class for you:

```sh
npx @beavory/cli g plugin refund-policy
```

```files
my-agent/
├── src/
│   ├── agents/
│   │   └── assistant.ts
│   ├── controllers/
│   │   └── main.ts
│   ├── plugins/
│   │   ├── refund-policy.ts
│   │   └── refund-policy.test.ts
│   └── main.ts
├── package.json
└── tsconfig.json
```

`refund-policy.ts` is the new file. You add `refund-policy.test.ts` in the last step.

```ts
// src/plugins/refund-policy.ts
import type { Plugin, PluginContext } from "@beavory/core";

export class RefundPolicyPlugin implements Plugin {
  readonly id = "refund-policy";

  setup(beavory: PluginContext): void {
    // Everything the plugin adds is registered here.
  }
}
```

A plugin needs only these two members. `id` is its name and must be unique in the Controller. `setup()` runs once, when the Controller starts.

### 2. Take options

The limits differ between applications, so take them in the constructor. The names at the top are used again in the next steps:

```ts
const PLUGIN_ID = "refund-policy";
const APPROVAL_ID = `${PLUGIN_ID}:approval`;
const REFUND_TOOL = "issue_refund";

export interface RefundPolicyOptions {
  /** Refunds above this amount wait for a manager. */
  approvalAbove: number;
  /** Refunds the model may ask for in one conversation. */
  maxPerConversation: number;
}

export class RefundPolicyPlugin implements Plugin {
  readonly id = PLUGIN_ID;
  private readonly options: RefundPolicyOptions;

  constructor(options: RefundPolicyOptions) {
    this.options = options;
  }

  setup(beavory: PluginContext): void {
    const { approvalAbove, maxPerConversation } = this.options;
  }
}
```

The next steps add code to `setup()`, below that line. Import what they use from `@beavory/core`, and `z` from `zod`; the [complete file](#the-complete-plugin) shows every import.

### 3. Tell the model the rule

A model that knows the rule can explain it to the customer. The `context.prepare` hook runs before every model request and returns what the model will see:

```ts
beavory.hook(context.prepare, event => ({
  ...event.payload,
  instructions: buildInstruction([
    ...event.payload.instructions.sections,
    { id: PLUGIN_ID, order: 100, content: `Refunds above $${approvalAbove} need a manager.` },
  ]),
}));
```

- `event.payload` is the whole request. Copy it with `...` and change only what you need.
- `buildInstruction()` joins the sections, lowest `order` first. The Agent's own instructions come first here.
- The section is not saved in the conversation. It is added again for each request.

### 4. Limit refunds in one conversation

An instruction is only a request: the model can ignore it. A rule that must hold belongs in `tool.before`, which runs before each tool call and decides whether it may go on.

This rule needs a count for each conversation. A field on the class would be shared by all customers, so use plugin state, which Beavory saves with the conversation:

```ts
const refunds = beavory.state.define({
  namespace: "refunds",
  version: 1,
  schema: z.object({ count: z.number().int() }),
  initial: { count: 0 },
});
beavory.hook(tool.before, (event, execution) => {
  if (event.payload.tool.name !== REFUND_TOOL) return;
  const { count } = execution.state.get(refunds);
  if (count >= maxPerConversation)
    return ToolDecision.deny("This conversation has reached its refund limit. Offer a call with support.");
  execution.state.update(refunds, { count: count + 1 });
});
```

- Returning nothing lets the call go on. `ToolDecision.deny(reason)` skips it, and the model reads the reason as the tool's result. Write the reason for the model: say what happened and what to do instead.
- The count is saved with the conversation, so it is still right after a restart if the Controller has a database.

### 5. Ask a manager

`tool.before` can also pause the run until a person answers. First describe the question, outside the class:

```ts
const approval = defineInterruption({
  id: APPROVAL_ID,
  version: 1,
  payloadSchema: z.object({ orderId: z.string(), amount: z.number() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: answer => answer.approved
    ? ToolDecision.allow()
    : ToolDecision.deny("A manager declined this refund. Tell the customer."),
});

// Lets TypeScript check the answer your app sends back.
declare module "@beavory/core" {
  interface InterruptionMap {
    [APPROVAL_ID]: typeof approval;
  }
}
```

`payloadSchema` is what the manager sees, `responseSchema` is the answer you accept, and `resolve` turns the answer into a decision. Then register it in `setup()` and ask:

```ts
beavory.interruptions.register(approval);
beavory.hook(tool.before, (event, execution) => {
  const { tool: called, arguments: args } = event.payload;
  if (called.name !== REFUND_TOOL || Number(args.amount) <= approvalAbove) return;
  return execution.suspend(approval, { orderId: String(args.orderId), amount: Number(args.amount) });
});
```

The run now ends with status `"suspended"`, and nothing is refunded yet.

> [!NOTE]
> Hooks run in the order you register them. The count comes first, so a customer who is over the limit is refused without bothering a manager.

### 6. Use the plugin

Give an instance to the Controller of your Agent, then answer the question when there is one:

```ts
const controller = new Controller({
  id: "support",
  agent,
  plugins: [new RefundPolicyPlugin({ approvalAbove: 100, maxPerConversation: 2 })],
});
await controller.initialize();

const result = await agent.generate("Please refund $250 on order 42.");
if (result.interrupt?.definitionId === "refund-policy:approval") {
  console.log(result.interrupt.payload); // { orderId: "42", amount: 250 }
  const approved = true; // from your manager's screen
  await agent.generate({ resume: { interrupt: result.interrupt, value: { approved } } });
}
```

The Agent and its tool did not change. In a project made by the CLI, pass the instance in `plugins` of `createMainController()` in `src/main.ts`.

### 7. Test it

`MockModel` plays a model that asks for the refunds you choose, so the test needs no API key and always gives the same result:

```ts
// src/plugins/refund-policy.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { createTool } from "@beavory/core/tool";
import { z } from "zod";
import { RefundPolicyPlugin } from "./refund-policy.js";

async function start(amounts: number[]) {
  const refunded: number[] = [];
  const issueRefund = createTool({
    name: "issue_refund",
    description: "Refund an amount in dollars on an order.",
    inputSchema: z.object({ orderId: z.string(), amount: z.number() }),
    execute: ({ amount }) => { refunded.push(amount); return "Refunded."; },
  });
  // The scripted model asks for one refund per turn, then answers.
  const model = new MockModel([
    ...amounts.map(amount => ({ toolCalls: [{ name: "issue_refund", input: { orderId: "42", amount } }] })),
    { text: "Done." },
  ]);
  const agent = new Agent({ id: "support", model, tools: { issue_refund: issueRefund } });
  const plugin = new RefundPolicyPlugin({ approvalAbove: 100, maxPerConversation: 2 });
  const controller = new Controller({ id: "test", agent, plugins: [plugin] });
  await controller.initialize();
  return { agent, controller, model, refunded };
}

test("refunds a small amount and tells the model the rule", async () => {
  const { agent, controller, model, refunded } = await start([20]);
  const result = await agent.generate("Refund $20.");
  assert.equal(result.status, "completed");
  assert.deepEqual(refunded, [20]);
  assert.match(model.calls[0]!.instructions.sections.at(-1)!.content, /above \$100 need a manager/);
  await controller.dispose();
});

test("waits for a manager above the limit", async () => {
  const { agent, controller, refunded } = await start([250]);
  const waiting = await agent.generate("Refund $250.");
  assert.equal(waiting.status, "suspended");
  assert.deepEqual(waiting.interrupt?.payload, { orderId: "42", amount: 250 });
  assert.deepEqual(refunded, []);

  if (waiting.interrupt?.definitionId !== "refund-policy:approval") throw new Error("Unexpected question");
  const result = await agent.generate({ resume: { interrupt: waiting.interrupt, value: { approved: true } } });
  assert.equal(result.status, "completed");
  assert.deepEqual(refunded, [250]);
  await controller.dispose();
});

test("stops after two refunds in one conversation", async () => {
  const { agent, controller, refunded } = await start([10, 20, 30]);
  await agent.generate("Refund everything.");
  assert.deepEqual(refunded, [10, 20]);
  await controller.dispose();
});
```

Run it with Node's own test runner:

```sh
npm run build && node --test "dist/**/*.test.js"
```

```text
✔ refunds a small amount and tells the model the rule
✔ waits for a manager above the limit
✔ stops after two refunds in one conversation
```

## The complete plugin

```ts
// src/plugins/refund-policy.ts
import {
  buildInstruction, context, defineInterruption, tool, ToolDecision,
  type Plugin, type PluginContext,
} from "@beavory/core";
import { z } from "zod";

const PLUGIN_ID = "refund-policy";
const APPROVAL_ID = `${PLUGIN_ID}:approval`;
const REFUND_TOOL = "issue_refund";

const approval = defineInterruption({
  id: APPROVAL_ID,
  version: 1,
  payloadSchema: z.object({ orderId: z.string(), amount: z.number() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: answer => answer.approved
    ? ToolDecision.allow()
    : ToolDecision.deny("A manager declined this refund. Tell the customer."),
});

// Lets TypeScript check the answer your app sends back.
declare module "@beavory/core" {
  interface InterruptionMap {
    [APPROVAL_ID]: typeof approval;
  }
}

export interface RefundPolicyOptions {
  /** Refunds above this amount wait for a manager. */
  approvalAbove: number;
  /** Refunds the model may ask for in one conversation. */
  maxPerConversation: number;
}

export class RefundPolicyPlugin implements Plugin {
  readonly id = PLUGIN_ID;
  private readonly options: RefundPolicyOptions;

  constructor(options: RefundPolicyOptions) {
    this.options = options;
  }

  setup(beavory: PluginContext): void {
    const { approvalAbove, maxPerConversation } = this.options;

    beavory.hook(context.prepare, event => ({
      ...event.payload,
      instructions: buildInstruction([
        ...event.payload.instructions.sections,
        { id: PLUGIN_ID, order: 100, content: `Refunds above $${approvalAbove} need a manager.` },
      ]),
    }));

    const refunds = beavory.state.define({
      namespace: "refunds",
      version: 1,
      schema: z.object({ count: z.number().int() }),
      initial: { count: 0 },
    });
    beavory.hook(tool.before, (event, execution) => {
      if (event.payload.tool.name !== REFUND_TOOL) return;
      const { count } = execution.state.get(refunds);
      if (count >= maxPerConversation)
        return ToolDecision.deny("This conversation has reached its refund limit. Offer a call with support.");
      execution.state.update(refunds, { count: count + 1 });
    });

    beavory.interruptions.register(approval);
    beavory.hook(tool.before, (event, execution) => {
      const { tool: called, arguments: args } = event.payload;
      if (called.name !== REFUND_TOOL || Number(args.amount) <= approvalAbove) return;
      return execution.suspend(approval, { orderId: String(args.orderId), amount: Number(args.amount) });
    });
  }
}
```

## Next steps

| You want to | Read |
| --- | --- |
| Change prompts, arguments or results, or write a log | [Hooks](hooks.md) |
| Ask a person before any tool | [Suspend and resume](suspend-and-resume.md) |
| Remember things between answers or conversations | [State and effects](state.md) |
| Share the plugin as a file or an npm package | [Package and load plugins](../authoring.md) |
