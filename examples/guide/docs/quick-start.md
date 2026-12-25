---
title: Quick start
description: Go from an empty folder to an agent that calls a tool, stream its answer as it arrives, and keep a conversation going, with an explanation of each step and of what it prints.
---

# Quick start

This page takes you from an empty folder to an agent that answers questions by calling a tool you wrote. You then stream its answer as the model writes it, and turn it into a conversation that remembers what was said. Each step explains what Beavory does and what you should see.

You need Node.js 24.22.1 or newer and an OpenAI API key. The examples make real model requests, which can cost money.

## 1. Create the project

```sh
mkdir weather-agent && cd weather-agent
npm init -y
npm pkg set type=module
npm install @beavory/core @beavory/openai zod
```

Create `.env` next to `package.json`, and keep it out of version control:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=your-model-id
```

`type=module` makes Node load your files as ES modules, which Beavory requires. `@beavory/core` is the SDK, `@beavory/openai` connects it to OpenAI models, and `zod` describes what your tools accept. [Installation](installation.md) explains each choice and the TypeScript setup.

## 2. Write an agent with a tool

Save this as `agent.ts`:

```ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const apiKey = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL;
if (!apiKey || !model) throw new Error("Set OPENAI_API_KEY and OPENAI_MODEL in .env.");

const FORECASTS: Record<string, { temperature: number; conditions: string }> = {
  paris: { temperature: 18, conditions: "cloudy" },
  tokyo: { temperature: 24, conditions: "sunny" },
};

const getWeather = createTool({
  name: "get_weather",
  description: "Get the current weather for a city. Temperatures are in °C.",
  inputSchema: z.object({ city: z.string().describe("City name, such as Paris") }),
  execute: ({ city }) => {
    const forecast = FORECASTS[city.toLowerCase()];
    if (!forecast) throw new Error(`No weather data for ${city}.`);
    return { city, ...forecast };
  },
});

const agent = new Agent({
  id: "weather",
  model: new OpenAIChat({ apiKey, model }),
  instructions: "You answer questions about the weather. Use get_weather; never guess.",
  tools: { get_weather: getWeather },
});

const result = await agent.generate("What's the weather like in Paris?");
console.log(result.status);
if (result.error) console.error(result.error.message); // for example, a wrong API key
for (const message of result.messages) {
  for (const part of message.content) {
    if (part.type === "text") console.log(part.text);
  }
}
```

The file has three parts.

**The tool.** A tool is a function the model can ask to call. `createTool()` takes four things:

- `name` identifies the tool. The model sees the key you use in the Agent's `tools`, so keep them the same.
- `description` is what the model reads to decide whether to call the tool. Say what it does and what it returns; a vague description is the most common reason a model ignores a tool.
- `inputSchema` is a zod schema. Beavory turns it into a JSON Schema for the model, and validates the model's arguments against it before `execute` runs. `.describe()` adds a hint the model sees for that field.
- `execute` receives the validated arguments, already typed (`city` is a `string`). What it returns goes back to the model as the tool result, so return plain JSON.

**The Agent.** `id` names the Agent; it must be unique in your process. `model` is the model adapter. `instructions` are the system instructions sent with every model request. `tools` maps the names the model sees to your tools.

**The call.** `generate()` runs one execution and resolves when it ends. The startup check turns a missing variable into a clear error, instead of the less helpful one you get when `undefined` reaches the model adapter.

## 3. Run it and read the result

```sh
node --env-file=.env agent.ts
```

You should see something like:

```text
completed
It's 18°C and cloudy in Paris right now.
```

Node runs the TypeScript file directly, and `--env-file` loads your credentials. Behind the single `generate()` call, Beavory made two model requests:

1. It sent the instructions, the question and the `get_weather` schema. The model answered with a tool call: `get_weather` with `{ "city": "Paris" }`.
2. Beavory validated the arguments, ran `execute`, and sent `{ city: "Paris", temperature: 18, conditions: "cloudy" }` back. With the data in hand, the model wrote its answer, and because it asked for no more tools, the execution ended.

`result.messages` holds all the messages the execution produced, not only the answer. That is why the code loops over messages and parts and prints only text. To see everything, replace the loop with `console.dir(result.messages, { depth: null })`:

```ts
// result.messages →
// [
//   { role: "assistant", content: [{ type: "tool-call", toolCallId: "...", toolName: "get_weather", arguments: { city: "Paris" } }] },
//   { role: "tool", content: [{ type: "data", data: { city: "Paris", temperature: 18, conditions: "cloudy" } }] },
//   { role: "assistant", content: [{ type: "text", text: "It's 18°C and cloudy in Paris right now." }] },
// ]
```

Each message also has an `id` and a `schemaVersion`. Your question is not in `messages`; it is the execution's input.

The rest of the result:

- `status` is `"completed"` when the model gave a final answer. It is `"stopped"` when a limit ended the run first (by default 32 turns, 64 model requests or 128 tool calls), and `"suspended"` when a tool is waiting for a person.
- `usage` sums the token counts of every model request in the execution.
- `threadId` and `streamId` identify the execution; you need them later for storage and resuming.

Now ask about a city the tool does not know. Change the question to `"What's the weather in Atlantis?"` and run again. `execute` throws, but the execution does not fail: the model receives `Tool failed: No weather data for Atlantis.` as the tool result and tells you it has no data. Throw from a tool when the model should know something went wrong and answer around it.

## 4. Stream the answer

`generate()` prints nothing until the run ends. For a chat interface you want the text as the model writes it, and you may want to show which tool is running. `stream()` runs the same execution and yields an event for each step.

Add `stream`, `text` and `tool` to the import from `@beavory/core`:

```ts
import { Agent, stream, text, tool } from "@beavory/core";
```

Then replace everything from `const result = ...` to the end of the file with:

```ts
for await (const event of agent.stream("What's the weather in Paris and Tokyo?")) {
  if (event.type === tool.start) {
    console.log(`→ ${event.payload.toolName} ${JSON.stringify(event.payload.arguments)}`);
  }
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.end) {
    process.stdout.write("\n");
    if (event.payload.status !== "completed") {
      console.error(`Run ${event.payload.status}: ${event.payload.error?.message ?? event.payload.reason}`);
    }
  }
}
```

Run it again. The model calls the tool for each city, then writes its answer piece by piece:

```text
→ get_weather {"city":"Paris"}
→ get_weather {"city":"Tokyo"}
Paris is 18°C and cloudy, while Tokyo is sunny at 24°C.
```

What the loop handles:

- `tool.start` arrives when a tool begins to run, with the name the model used and the validated `arguments`. Its partner `tool.end` carries the result and a `status` of `succeeded` or `failed`.
- `text.delta` carries the next piece of the answer in `payload.delta`. Write the pieces as they arrive; together they form the text of the last message.
- `stream.end` ends the run; only the `state.changed` snapshot it produces follows it. Its payload is the same object a `generate()` result is: `status`, `messages` and `usage`, plus `reason` (such as `MaxTurns` for a stopped run) and `error` for a failed one.

Both ways to call report a failure the same way. When the model request fails, for example because the API key is wrong, `stream()` ends with `stream.end` and status `"failed"`, and `generate()` resolves with that same outcome, so check `result.status` before you use the answer. Only an error that keeps the execution from starting or being recorded arrives as a `stream.error` event, and makes `generate()` throw. [Streaming](agents/streaming.md) lists every event and shows how to render them in a UI.

## 5. Keep a conversation

Each `generate()` or `stream()` call starts fresh: the model sees only that call's input. Ask "And in Tokyo?" in a second call, and the model does not know you were talking about the weather. There are two ways to continue.

### Pass the earlier messages yourself

Pass an array of messages instead of a string. Include your first question, the messages the first call produced, and the new question:

```ts
import { HumanMessage } from "@beavory/core";

const question = new HumanMessage("What's the weather like in Paris?");
const first = await agent.generate(question);
if (first.status !== "completed") throw new Error(`First answer ${first.status}`);
const second = await agent.generate([
  question,
  ...first.messages,
  new HumanMessage("And in Tokyo?"),
]);
```

`first.messages` holds only what the execution produced, so add `question` yourself. This works well when your application already stores the history, such as in its own database. You decide what to keep and what to send.

### Let a Session keep the history

When Beavory should keep the history for you, put the Agent in a `Controller` and talk to it through a `Session`. Replace everything after the `const agent = ...` statement with:

```ts
const controller = new Controller({ id: "weather-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({ threadId: "first-chat" });

  let answered = () => {};
  session.subscribe(event => {
    if (event.type === text.delta) process.stdout.write(event.payload.delta);
    if (event.type === stream.end) {
      process.stdout.write("\n");
      answered();
    }
  });

  async function ask(message: string): Promise<void> {
    const done = new Promise<void>(resolve => (answered = resolve));
    await session.followUp(message);
    await done;
  }

  await ask("What's the weather like in Paris?");
  await ask("And in Tokyo?");
} finally {
  await controller.dispose();
}
```

Add `Controller` to the import from `@beavory/core`, and run it. The second answer is about the weather in Tokyo, because the Session sent the whole conversation:

```text
It's 18°C and cloudy in Paris right now.
Tokyo is sunny and 24°C.
```

How the pieces work together:

- **The Controller** is the runtime around the Agent. `initialize()` prepares it, and every other method throws `ControllerNotReady` until it resolves. `dispose()` in `finally` closes the Session and shuts everything down, even when something throws.
- **The Session** is one conversation. `threadId` creates a **Thread** named `first-chat` and selects it; the Thread stores every message, so each new question is sent with the history before it.
- **`followUp()` returns when your message is queued**, not when the model answers. The answer arrives as events on `subscribe()`, the same events `stream()` yields. That is why `ask()` waits for `stream.end` before it returns. A message sent while the model is still answering waits in the Session's queue.
- **The history lives in memory.** When the process exits, it is gone. Add a [storage plugin](../integrations/storage.md) to keep it in a database and restore the Session later.

## When something goes wrong

| You see | Cause and fix |
| --- | --- |
| `Set OPENAI_API_KEY and OPENAI_MODEL in .env.` | The env file was not loaded or is missing a value. Run from the project folder with `--env-file=.env`. |
| `.env: not found` | Node cannot find the env file. Run the command in the folder that contains `.env`. |
| `ERR_PACKAGE_PATH_NOT_EXPORTED` | The file runs as CommonJS. Set `"type": "module"` in `package.json`. |
| An error from OpenAI, such as 401 or "model not found" | The key or the model ID is wrong, or your account cannot use that model. `generate()` resolves and `stream()` ends with status `failed`; `result.error` holds the provider's error. |
| The model answers without calling the tool | Make the tool's `description` and the Agent's `instructions` say when to use it. |
| Status `stopped` with reason `MaxTurns` or `MaxToolCalls` | The model kept calling tools until a limit stopped it. See [Limits](agents/index.md#limits). |

## Next

| Goal | Start here |
| --- | --- |
| Understand how the building blocks fit | [Introduction](index.md) |
| Configure instructions, limits and models | [Agents](agents/index.md) |
| Validate results, handle tool errors, ask the user | [Tools](agents/tools.md) |
| React to tool calls and render a UI | [Streaming](agents/streaming.md) |
| Keep a conversation going across restarts | [Sessions](sessions/index.md), [Storage](../integrations/storage.md) |
| Generate a project with the same pieces | [CLI](cli/index.md) |
| Serve the agent over HTTP | [Server](server/index.md) |
| Look up `generate()` and `stream()` | [Reference: Agent](../reference/agent.md) |
