import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../src/lib/connection";

const AGENTS = [{ id: "support" }];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const error = (status: number, code: string) => json(status, { error: { name: "E", code, message: "No Beavory server at http://a", source: "beavory", retryable: true } });
let connection: Connection;
let answer: () => Response | Promise<Response>;
let requests: Request[];
beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  answer = () => json(200, AGENTS);
  connection = new Connection({ baseURL: "http://127.0.0.1:4118", fetch: async (input, init) => { requests.push(new Request(input, init)); return answer(); } });
});
afterEach(() => { connection.dispose(); vi.useRealTimers(); });

it("is ready with the agents and tells its listeners", async () => {
  const seen: string[] = [];
  connection.subscribe(() => seen.push(connection.get().status));
  expect(connection.get()).toEqual({ status: "connecting" });
  await connection.check();
  expect(connection.get()).toEqual({ status: "ready", agents: AGENTS });
  expect(seen).toEqual(["ready"]);
});

it("is offline while the server is down and becomes ready by itself", async () => {
  answer = () => error(502, "ServerUnreachable");
  await connection.check();
  expect(connection.get()).toEqual({ status: "offline", message: "No Beavory server at http://a", agents: [] });
  answer = () => json(200, AGENTS);
  await vi.advanceTimersByTimeAsync(2000);
  expect(connection.get()).toEqual({ status: "ready", agents: AGENTS });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toHaveLength(2);
});

it("notices from any request that the server or the playground stopped, and keeps the agents it knows", async () => {
  await connection.check();
  answer = () => error(502, "ServerUnreachable");
  await expect(connection.client.getAgent("support" as string).listTools()).rejects.toThrow();
  expect(connection.get()).toMatchObject({ status: "offline", agents: AGENTS });
  answer = () => json(200, AGENTS);
  await vi.advanceTimersByTimeAsync(2000);
  answer = () => Promise.reject(new TypeError("Failed to fetch"));
  await expect(connection.client.getAgent("support" as string).listTools()).rejects.toThrow();
  expect(connection.get()).toMatchObject({ status: "offline", message: "The playground is not running. Start it again with beavory dev" });
});

it("does not take a request the page cancelled for a stopped server", async () => {
  await connection.check();
  answer = () => Promise.reject(new DOMException("Aborted", "AbortError"));
  await expect(connection.client.listAgents()).rejects.toThrow();
  expect(connection.get().status).toBe("ready");
});

it("asks for a token on 401, sends it as Bearer and reports a rejected one", async () => {
  answer = () => error(401, "Unauthorized");
  await connection.check();
  expect(connection.get()).toEqual({ status: "unauthorized", rejected: false, agents: [] });
  await connection.signIn(" key ");
  expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer key");
  expect(connection.get()).toEqual({ status: "unauthorized", rejected: true, agents: [] });
  answer = () => json(200, AGENTS);
  await connection.signIn("right");
  expect(connection.get().status).toBe("ready");
  await connection.client.listAgents();
  expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer right");
  answer = () => error(401, "Unauthorized");
  await expect(connection.client.listAgents()).rejects.toThrow();
  expect(connection.get()).toEqual({ status: "unauthorized", rejected: true, agents: AGENTS });
});

it("refuses a token that cannot be a header without sending it", async () => {
  await connection.signIn("a\nb");
  expect(requests).toHaveLength(0);
  expect(connection.get()).toEqual({ status: "unauthorized", rejected: true, agents: [] });
});

it("is forbidden on 403 and does not retry", async () => {
  answer = () => error(403, "Forbidden");
  await connection.check();
  expect(connection.get()).toEqual({ status: "forbidden" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toHaveLength(1);
});

it("shows another failure instead of an endless wait", async () => {
  answer = () => error(500, "InternalError");
  await connection.check();
  expect(connection.get()).toMatchObject({ status: "offline" });
});

it("keeps trying when a server that was down first answers with a failure", async () => {
  answer = () => error(502, "ServerUnreachable");
  await connection.check();
  answer = () => error(500, "InternalError");
  await vi.advanceTimersByTimeAsync(2000);
  answer = () => json(200, AGENTS);
  await vi.advanceTimersByTimeAsync(2000);
  expect(connection.get().status).toBe("ready");
});

it("stays ready when a model provider fails, which the server also answers with 502", async () => {
  await connection.check();
  answer = () => error(502, "ProviderError");
  await expect(connection.client.getAgent("support" as string).listTools()).rejects.toThrow();
  expect(connection.get().status).toBe("ready");
});

it("lets only the agent list decide that nothing is allowed", async () => {
  await connection.check();
  answer = () => error(502, "ServerUnreachable");
  await connection.check();
  answer = () => error(403, "Forbidden");
  await expect(connection.client.getAgent("support" as string).listTools()).rejects.toThrow();
  expect(connection.get().status).toBe("offline");
});
