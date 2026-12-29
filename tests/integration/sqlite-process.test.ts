import { createTestDatabase } from "../../plugins/database/libsql/test/database-fixture.js";
import { removeSqliteTestDirectory as rm } from "../helpers/sqlite-cleanup.js";
import { z } from "zod";
import { expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MockRuntime } from "../../packages/core/src/testing/mock-runtime.js";
import { createTool } from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";
import { appendFileSync } from "node:fs";
const OPENING_PROCESSES = 4;
const OPENED_DATABASES = 20;
const supportsSpawn = !spawnSync(process.execPath, ["--version"]).error;
it.skipIf(!supportsSpawn)(
  "fences two real processes racing with the same logical controller ID",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "beavory-process-")),
      filename = join(directory, "state.db");
    const run = (participant: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["tests/fixtures/sqlite-worker.ts", filename, participant],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(Error(stderr)),
        );
      });
    try {
      await Promise.all([run("a"), run("b")]);
      const results = await Promise.all(
        ["a", "b"].map(async (id) =>
          JSON.parse(await readFile(filename + "." + id + ".result", "utf8")),
        ),
      );
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.find((result) => !result.ok).code).toBe("OwnerActive");
    } finally {
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);
it.skipIf(!supportsSpawn).each(["state", "graph", "evals", "vector"])(
  "lets several processes open the same empty databases for %s storage at once",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "beavory-open-"));
    try {
      const children = Array.from({ length: OPENING_PROCESSES }, () => spawn(
        process.execPath,
        ["tests/fixtures/sqlite-open-worker.ts", kind, directory, String(OPENED_DATABASES)],
        { stdio: ["pipe", "pipe", "pipe"] },
      ));
      const finished = children.map((child) => new Promise<void>((resolve, reject) => {
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("exit", (code) => code === 0 ? resolve() : reject(Error(stderr)));
      }));
      const results = Promise.all(finished);
      // Every process has loaded its modules before the first one opens a database.
      await Promise.race([results, Promise.all(children.map((child) => new Promise((resolve) => child.stdout.once("data", resolve))))]);
      for (const child of children) child.stdin.end("go");
      await results;
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
it.skipIf(!supportsSpawn).each(["crash-model-result", "crash-tool-dispatch"])(
  "recovers SQLite after an actual process exits at %s",
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "beavory-crash-")),
      filename = join(directory, "state.db");
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["tests/fixtures/sqlite-worker.ts", filename, mode],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(Error(stderr)),
        );
      });
      const identity = JSON.parse(
        await readFile(filename + ".execution", "utf8"),
      );
      const db = new DatabaseSync(filename);
      db.prepare("UPDATE leases SET expires_at=0 WHERE thread_id=?").run(
        identity.threadId,
      );
      db.close();
      const harness = await MockRuntime.create({
        backend: await createLibsqlBackend({ database: createTestDatabase(filename) }),
        plugins: [
          {
            id: "tools",
            setup(beavory) {
              beavory.tools.register(
                createTool({
                  name: "write",
                  description: "write",
                  inputSchema: z.object({}),
                  execute: async () => {
                    appendFileSync(filename + ".effects", "write\n");
                    return "done";
                  },
                }),
              );
            },
          },
        ],
        modelScripts: [{ text: "finished" }],
      });
      try {
        const recovery = harness.collect(
          harness.admit({ kind: "recover", ...identity }),
        );
        await recovery;
        const recovered = await harness.records(identity.streamId);
        if (mode === "crash-tool-dispatch") {
          expect(recovered.stream.status).toBe("cancelled");
          expect(recovered.tools[0]).toMatchObject({
            status: "interrupted",
            resultMessageId: expect.any(String),
          });
          expect(harness.provider.calls).toHaveLength(0);
        } else {
          expect(recovered.stream.status).toBe("completed");
          expect(harness.provider.calls).toHaveLength(1);
        }
        expect(
          (await readFile(filename + ".effects", "utf8")).trim().split("\n"),
        ).toHaveLength(1);
      } finally {
        await harness.dispose();
      }
    } finally {
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);
