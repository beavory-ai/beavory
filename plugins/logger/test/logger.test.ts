import {
  model as modelHooks,
  stream as streamHooks,
  diagnostic as diagnosticHooks,
  shutdown as shutdownHooks,
  text,
  type ErrorInfo,
  type PluginContext,
} from "@beavory/core";
import { expect, it, vi } from "vitest";
import {
  HumanMessage,
  MessageCodec,
  MemoryStorage,
  type Plugin,
} from "@beavory/core";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import { LOGGED_EVENTS, LoggerPlugin, type LogEntry } from "@beavory/logger";

it("logs provider errors with execution identity and persists their source", async () => {
  const entries: LogEntry[] = [];
  const error = Object.assign(new Error("Rate limited"), {
    code: "rate_limit_exceeded",
    status: 429,
  });
  const logger = new LoggerPlugin({
    transports: [
      {
        write: (entry) => {
          entries.push(entry);
        },
      },
    ],
  });
  expect(logger).toBeInstanceOf(LoggerPlugin);
  const harness = await MockRuntime.create({
    modelScripts: [{ error }],
    plugins: [logger],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input",
      threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("hi"))],
      model: harness.provider.ref,
    });
    await harness.collect(stream);
    expect(entries.find((e) => e.type === modelHooks.error)).toMatchObject({
      level: "error",
      threadId: thread.id,
      streamId: stream.id,
      payload: {
        error: {
          source: "provider",
          providerId: "mock",
          code: "rate_limit_exceeded",
          details: { status: 429 },
        },
      },
    });
    expect((await harness.records(stream.id!)).stream.error).toMatchObject({
      source: "provider",
      code: "rate_limit_exceeded",
    });
  } finally {
    await harness.dispose();
  }
});

it("reports observer and plugin notification failures without recursive logger errors", async () => {
  const entries: LogEntry[] = [];
  const broken: Plugin = {
    id: "broken",
    setup(beavory) {
      beavory.hook(modelHooks.start, () => {
        throw Error("plugin failed");
      });
    },
  };
  const harness = await MockRuntime.create({
    modelScripts: [{ text: "ok" }],
    plugins: [
      new LoggerPlugin({
        transports: [
          {
            write: (entry) => {
              entries.push(entry);
            },
          },
        ],
      }),
      broken,
    ],
  });
  try {
    const session = await harness.controller.createSession({
      model: harness.provider.ref,
    });
    const thread = await session.thread.create();
    const done = new Promise<void>((resolve) =>
      session.subscribe(streamHooks.end, () => resolve()),
    );
    session.subscribe(modelHooks.start, () => {
      throw Error("observer failed");
    });
    await session.followUp(new HumanMessage("hi"));
    await done;
    expect(entries.filter((e) => e.type === diagnosticHooks)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: thread.id,
          payload: {
            error: expect.objectContaining({
              source: "plugin",
              pluginId: "broken",
            }),
          },
        }),
        expect.objectContaining({
          threadId: thread.id,
          payload: {
            error: expect.objectContaining({ source: "application" }),
          },
        }),
      ]),
    );
  } finally {
    await harness.dispose();
  }
});

it.each([false, true])(
  "isolates logger writer failure (async=%s)",
  async (asynchronous) => {
    const write = vi.fn(() => {
      if (asynchronous) return Promise.reject(Error("sink unavailable"));
      throw Error("sink unavailable");
    });
    const silent = await MockRuntime.create({
      modelScripts: [{ text: "ok" }],
      plugins: [new LoggerPlugin({ transports: [{ write }] })],
    });
    try {
      const result = await silent.agent.generate(new HumanMessage("hi"), {
        model: silent.provider.ref,
      });
      expect(result.status).toBe("completed");
      expect(write.mock.calls.length).toBeLessThan(100);
    } finally {
      await silent.dispose();
    }
  },
);

it("logs storage failures and rethrows the original exception", async () => {
  const entries: LogEntry[] = [];
  const backend = await new MemoryStorage().state();
  const harness = await MockRuntime.create({
    backend,
    plugins: [
      new LoggerPlugin({
        transports: [
          {
            write: (entry) => {
              entries.push(entry);
            },
          },
        ],
      }),
    ],
  });
  const original = backend.commits.commit;
  try {
    const thread = await harness.createThread();
    const error = Error("disk failed");
    backend.commits.commit = async () => {
      throw error;
    };
    await expect(
      harness.collect(
        harness.admit({
          kind: "input",
          threadId: thread.id,
          input: [MessageCodec.encode(new HumanMessage("hi"))],
          model: harness.provider.ref,
        }),
      ),
    ).rejects.toBe(error);
    expect(entries.find((e) => e.type === diagnosticHooks)).toMatchObject({
      payload: {
        error: {
          source: "storage",
          backendId: "memory",
          message: "disk failed",
        },
      },
    });
  } finally {
    backend.commits.commit = original;
    await harness.dispose();
  }
});

it("logs decision hook failures without exposing mutable services to diagnostics", async () => {
  const contexts: Record<string, unknown>[] = [];
  const entries: LogEntry[] = [];
  const harness = await MockRuntime.create({
    plugins: [
      new LoggerPlugin({
        transports: [
          {
            write: (entry) => {
              entries.push(entry);
            },
          },
        ],
      }),
      {
        id: "policy",
        setup(beavory) {
          beavory.hook(streamHooks.before, () => {
            throw Error("policy failed");
          });
          beavory.hook(diagnosticHooks, (_event, context) => {
            contexts.push(context);
          });
        },
      },
    ],
  });
  try {
    const result = await harness.agent.generate(new HumanMessage("hi"), {
      model: harness.provider.ref,
    });
    expect(result.status).toBe("failed");
    expect(result.error).toMatchObject({
      source: "plugin",
      pluginId: "policy",
    });
    expect(entries.find((e) => e.type === diagnosticHooks)).toMatchObject({
      threadId: result.threadId,
      streamId: result.streamId,
    });
    expect(contexts.length).toBeGreaterThan(0);
    for (const context of contexts) {
      expect(context).not.toHaveProperty("state");
      expect(context).not.toHaveProperty("effects");
      expect(context).not.toHaveProperty("models");
      expect(context).not.toHaveProperty("suspend");
    }
  } finally {
    await harness.dispose();
  }
});

it("writes JSON to stderr by default and stops receiving events after detach", async () => {
  const stderr = vi.spyOn(console, "error").mockImplementation(() => { });
  const harness = await MockRuntime.create({
    modelScripts: [{ text: "one" }, { text: "two" }],
    plugins: [new LoggerPlugin()],
  });
  try {
    await harness.agent.generate(new HumanMessage("hi"), {
      model: harness.provider.ref,
    });
    expect(stderr.mock.calls.map(([line]) => JSON.parse(line))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: streamHooks.end,
          level: "info",
          agentId: "test-agent",
        }),
      ]),
    );
    await harness.controller.plugins.detach("logger");
    const count = stderr.mock.calls.length;
    await harness.agent.generate(new HumanMessage("hi again"), {
      model: harness.provider.ref,
    });
    expect(stderr).toHaveBeenCalledTimes(count);
  } finally {
    await harness.dispose();
    stderr.mockRestore();
  }
});

it("logs model requests only at debug", async () => {
  for (const level of ["info", "debug"] as const) {
    const entries: LogEntry[] = [];
    const harness = await MockRuntime.create({
      modelScripts: [{ text: "ok" }],
      plugins: [new LoggerPlugin({ level, transports: [{ write: (entry) => { entries.push(entry); } }] })],
    });
    try {
      await harness.agent.generate("hello", { model: harness.provider.ref });
    } finally {
      await harness.dispose();
    }
    const starts = entries.filter((entry) => entry.type === modelHooks.start);
    expect(starts.map((entry) => entry.level)).toEqual(level === "debug" ? ["debug"] : []);
  }
});

it("subscribes to exactly LOGGED_EVENTS and writes only those types", async () => {
  const hooked: string[] = [];
  new LoggerPlugin({ transports: [] }).setup({
    hook: (name: string) => { hooked.push(name); },
    defer: () => { },
  } as unknown as PluginContext);
  expect(hooked.filter((name) => name !== shutdownHooks)).toEqual([...LOGGED_EVENTS]);

  const entries: LogEntry[] = [];
  const harness = await MockRuntime.create({
    modelScripts: [{ text: "ok" }],
    plugins: [new LoggerPlugin({ level: "debug", transports: [{ write: (entry) => { entries.push(entry); } }] })],
  });
  try {
    const session = await harness.controller.createSession({ model: harness.provider.ref });
    await session.thread.create();
    const done = new Promise<void>((resolve) => session.subscribe(streamHooks.end, () => resolve()));
    await session.followUp(new HumanMessage("hi"));
    await done;
    await session.close();
  } finally {
    await harness.dispose();
  }
  expect(entries.length).toBeGreaterThan(10);
  for (const entry of entries) expect(LOGGED_EVENTS).toContain(entry.type);
});

it("narrows the payload type by entry type", () => {
  const inspect = (entry: LogEntry) => {
    const timestamp: string = entry.timestamp;
    void timestamp;
    if (entry.type === modelHooks.error) {
      const error: ErrorInfo = entry.payload.error;
      void error;
    }
    if (entry.type === text.end) {
      const value: string = entry.payload.text;
      void value;
      // @ts-expect-error text.end carries no error
      entry.payload.error;
    }
    // @ts-expect-error the logger never writes model.select
    if (entry.type === modelHooks.select) return;
  };
  void inspect;
});
