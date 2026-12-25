import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { Agent, Controller, defineTool, type Session } from "@beavory/core";
import { z } from "zod";
import { OpenAIPlugin } from "../src/index.js";

type Api = "responses" | "chat-completions";
const other = (api: Api): Api => (api === "responses" ? "chat-completions" : "responses");

function sse(events: unknown[], named: boolean) {
  return new Response(
    events
      .map((event) => (named ? `event: ${(event as { type: string }).type}\n` : "") + `data: ${JSON.stringify(event)}\n\n`)
      .join("") + (named ? "" : "data: [DONE]\n\n"),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** The first request answers with reasoning and a tool call; every later one with text. */
function transport() {
  const bodies: { url: string; body: any }[] = [];
  let answers = 0;
  const fetch = async (url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") return new Response("{}", { status: 404 });
    const body = JSON.parse(init.body);
    bodies.push({ url: String(url), body });
    const id = "answer-" + ++answers;
    const responses = String(url).endsWith("/responses");
    if (bodies.length === 1)
      return responses
        ? sse([{
          type: "response.completed", response: {
            id, status: "completed", output: [
              { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }], encrypted_content: "secret" },
              { type: "function_call", id: "fc_1", call_id: "call-1", name: "lookup", arguments: '{"q":"x"}' },
            ]
          }
        }], true)
        : sse([
          {
            id, object: "chat.completion.chunk", model: "m", created: 1, choices: [{
              index: 0, logprobs: null, finish_reason: null, delta: {
                role: "assistant", reasoning_content: "thinking",
                tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
              }
            }]
          },
          { id, object: "chat.completion.chunk", model: "m", created: 1, choices: [{ index: 0, logprobs: null, finish_reason: "tool_calls", delta: {} }] },
        ], false);
    const text = "reply " + answers;
    return responses
      ? sse([{
        type: "response.completed", response: {
          id, status: "completed", output: [
            { type: "message", id: "msg-" + answers, role: "assistant", content: [{ type: "output_text", text, annotations: [] }] },
          ]
        }
      }], true)
      : sse([
        { id, object: "chat.completion.chunk", model: "m", created: 1, choices: [{ index: 0, logprobs: null, finish_reason: null, delta: { role: "assistant", content: text } }] },
        { id, object: "chat.completion.chunk", model: "m", created: 1, choices: [{ index: 0, logprobs: null, finish_reason: "stop", delta: {} }] },
      ], false);
  };
  return { bodies, fetch };
}

async function turn(session: Session, input: string) {
  const done = new Promise<void>((resolve, reject) => {
    const stop = session.subscribe((event) => {
      if (event.type === "stream.end") {
        stop();
        if (event.payload.status === "completed") resolve();
        else reject(Error(event.payload.error?.message ?? event.payload.status));
      }
      if (event.type === "stream.error") { stop(); reject(Error(event.payload.error.message)); }
    });
  });
  await session.followUp(input);
  await done;
}

const history = (api: Api, body: any): any[] => (api === "responses" ? body.input : body.messages);
const rebuilt = {
  responses: [
    { type: "function_call", call_id: "call-1", name: "lookup", arguments: '{"q":"x"}' },
    { type: "function_call_output", call_id: "call-1", output: "found" },
  ],
  "chat-completions": [
    { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }] },
    { role: "tool", tool_call_id: "call-1", content: "found" },
  ],
};

it.each(["responses", "chat-completions"] as const)(
  "switches a Session Thread answered through %s to other models, providers and protocols, then replays the original state",
  async (api) => {
    const { bodies, fetch } = transport();
    const provider = (providerId: string, protocol: Api) =>
      new OpenAIPlugin({ providerId, api: protocol, apiKey: "test", baseURL: `https://${providerId}.test/v1`, connectionId: providerId, fetch } as never);
    const lookup = defineTool({ name: "lookup", description: "Look up", inputSchema: z.object({ q: z.string() }), execute: () => "found" });
    const agent = new Agent({ id: randomUUID(), model: { providerId: "origin", modelId: "first" }, tools: { lookup } });
    const controller = new Controller({
      id: randomUUID(),
      agent,
      plugins: [provider("origin", api), provider("router", api), provider("protocol", other(api))],
    });
    await controller.initialize();
    try {
      const session = await controller.createSession();
      await session.thread.create();
      await turn(session, "start");
      expect(bodies).toHaveLength(2);

      const targets: [string, Api, string][] = [
        ["second", api, "https://origin.test/v1"],
        ["router/second", api, "https://router.test/v1"],
        ["protocol/second", other(api), "https://protocol.test/v1"],
      ];
      for (const [model, protocol, baseURL] of targets) {
        await session.model.switch(model);
        await turn(session, "after " + model);
        const last = bodies.at(-1)!;
        expect(last.url.startsWith(baseURL)).toBe(true);
        expect(last.body.model).toBe("second");
        const sent = history(protocol, last.body);
        for (const item of rebuilt[protocol]) expect(sent).toContainEqual(item);
        expect(JSON.stringify(sent)).not.toMatch(/secret|thinking/);
      }

      await session.model.switch("origin/first");
      await turn(session, "back");
      const replayed = history(api, bodies.at(-1)!.body);
      if (api === "responses")
        expect(replayed).toContainEqual(expect.objectContaining({ type: "reasoning", encrypted_content: "secret" }));
      else
        expect(replayed).toContainEqual(expect.objectContaining({ role: "assistant", reasoning_content: "thinking" }));
    } finally {
      await controller.dispose();
    }
  },
);
