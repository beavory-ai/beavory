import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

class FakeChild extends EventEmitter {
  connected = true;
  send = vi.fn();
  kill = vi.fn();
}

let child: FakeChild;
vi.mock("node:child_process", () => ({ fork: () => (child = new FakeChild()) }));

const { NodeProcessExecutor } = await import("../src/node-executor.js");

describe("NodeProcessExecutor messages", () => {
  it.each([
    ["null", null],
    ["a string", "done"],
    ["an unknown type", { type: "other" }],
    ["a call without an id", { type: "call", name: "f", input: {} }],
    ["a done without logs", { type: "done", result: 1 }],
    ["a done with a malformed error", { type: "done", error: "bad", logs: [] }],
  ])("ends the run on %s from the child", async (_label, message) => {
    const result = new NodeProcessExecutor().execute("", {}, AbortSignal.any([]));
    expect(() => child.emit("message", message)).not.toThrow();
    await expect(result).rejects.toMatchObject({ code: "CodeExecutorInvalidMessage" });
    expect(child.kill).toHaveBeenCalled();
  });

  it("accepts a well-formed done message", async () => {
    const result = new NodeProcessExecutor().execute("", {}, AbortSignal.any([]));
    child.emit("message", { type: "done", error: { name: "Error", message: "x", line: 1 }, logs: ["a"] });
    await expect(result).resolves.toEqual({ error: { name: "Error", message: "x", line: 1 }, logs: ["a"] });
  });
});
