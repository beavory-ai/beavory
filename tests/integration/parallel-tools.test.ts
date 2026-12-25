import { createTestDatabase } from "../../plugins/database/libsql/test/database-fixture.js";
import { expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { removeSqliteTestDirectory as rm } from "../helpers/sqlite-cleanup.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { MockRuntime } from "../../packages/core/src/testing/mock-runtime.js";
import {
  AssistantMessage,
  HumanMessage,
  MessageCodec,
  BeavoryError,
  ToolMessage,
  defineTool,
} from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";

it("recovers SQLite tool results committed before their messages without repeating external work", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beavory-parallel-"));
  const backend = await createLibsqlBackend({
    database: createTestDatabase(join(directory, "state.db")),
  });
  const originalCommit = backend.commits.commit;
  let failed = false,
    executed = 0;
  backend.commits.commit = async (batch, lease) => {
    if (
      !failed &&
      batch.checkpoint.cause === "MessageCommitted" &&
      batch.messages.append.at(-1)?.role === "tool"
    ) {
      failed = true;
      throw new BeavoryError("StorageUnavailable", "failed message publication");
    }
    return originalCommit(batch, lease);
  };
  const work = defineTool({
    name: "work",
    description: "Work",
    inputSchema: z.object({ index: z.number() }),
    execute: async ({ index }) => {
      executed++;
      return new ToolMessage([{ type: "data", data: { index } }], {
        id: "result-" + index,
        metadata: { index },
      });
    },
  });
  const harness = await MockRuntime.create({
    backend,
    tools: { work },
    modelScripts: [
      {
        response: {
          message: MessageCodec.encode(
            new AssistantMessage(
              [0, 1, 2].map((index) => ({
                type: "tool-call",
                toolName: "work",
                toolCallId: "call-" + index,
                arguments: { index },
              })),
            ),
          ),
        },
      },
      { text: "done" },
    ],
  });
  try {
    const thread = await harness.createThread();
    const stream = harness.admit({
      kind: "input",
      threadId: thread.id,
      input: [MessageCodec.encode(new HumanMessage("work"))],
      model: { providerId: "mock", modelId: "test" },
    });
    await expect(harness.collect(stream)).rejects.toMatchObject({
      code: "StorageUnavailable",
    });
    expect(executed).toBe(3);
    const saved = await harness.records(stream.id!);
    expect(saved.tools.every((tool) => tool.result !== null)).toBe(true);
    expect(
      saved.messages.filter((message) => message.role === "tool"),
    ).toHaveLength(0);
    await harness.collect(
      harness.admit({
        kind: "recover",
        threadId: thread.id,
        streamId: stream.id!,
      }),
    );
    expect(executed).toBe(3);
    const records = await harness.records(stream.id!);
    expect(records.stream.status).toBe("completed");
    expect(
      records.messages
        .filter((message) => message.role === "tool")
        .map((message) => [
          message.id,
          message.toolCallId,
          message.metadata?.index,
        ]),
    ).toEqual(
      [0, 1, 2].map((index) => ["result-" + index, "call-" + index, index]),
    );
    expect(harness.provider.calls).toHaveLength(2);
    expect(
      (await backend.checkpoints.list(thread.id)).every(
        (checkpoint) =>
          checkpoint.execution?.phase !== "ToolPending" ||
          checkpoint.execution.pendingToolExecutionIds.length > 0,
      ),
    ).toBe(true);
  } finally {
    await harness.dispose();
    await backend.close();
    const target = resolve(directory);
    if (
      !target.startsWith(resolve(tmpdir()) + "\\") &&
      !target.startsWith(resolve(tmpdir()) + "/")
    )
      throw Error("Unsafe cleanup target");
    await rm(target, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});
