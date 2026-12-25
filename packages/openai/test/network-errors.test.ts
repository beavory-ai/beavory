import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { Agent, errorInfo } from "@beavory/core";
import { OpenAIChat, OpenAIEmbedding } from "../src/index.js";

// The SDK gives up on a request after this long, so the never-answering fetch below ends in its timeout error.
const SDK_TIMEOUT_MS = 50;

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}
/** A fetch that never answers, until the SDK's timeout aborts it. */
const hanging: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));

for (const api of ["responses", "chat-completions"] as const) {
  it(`${api} reports a connection failure and an SDK timeout as retryable`, async () => {
    const options = { api, apiKey: "fixture", model: "fixture", maxRetries: 0 } as const;
    for (const model of [
      // The SDK's APIConnectionError, whose cause is fetch's TypeError, whose cause holds ECONNREFUSED.
      new OpenAIChat({ ...options, baseURL: `http://127.0.0.1:${await closedPort()}/v1` }),
      // The SDK's APIConnectionTimeoutError, which has no cause.
      new OpenAIChat({ ...options, fetch: hanging, timeout: SDK_TIMEOUT_MS }),
    ]) {
      const agent = new Agent({ id: crypto.randomUUID(), model });
      try {
        const outcome = await agent.generate("task");
        expect(outcome).toMatchObject({ status: "failed", error: { source: "provider", retryable: true } });
      } finally {
        await agent.shutdown();
      }
    }
  });
}

it("embedding reports a connection failure and an SDK timeout as retryable", async () => {
  const options = { apiKey: "fixture", model: "fixture", maxRetries: 0 };
  for (const embedding of [
    new OpenAIEmbedding({ ...options, baseURL: `http://127.0.0.1:${await closedPort()}/v1` }),
    new OpenAIEmbedding({ ...options, fetch: hanging, timeout: SDK_TIMEOUT_MS }),
  ]) {
    const error = await embedding.embedQuery("text").catch((thrown: unknown) => thrown);
    expect(errorInfo(error).retryable).toBe(true);
  }
});
