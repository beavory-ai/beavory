import Database from "libsql";
import { rm } from "node:fs/promises";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { TypeSafe, TypeSafeAPIError, typesafeCalls } from "@beavory/typesafe";
import { BeavoryError, createRecords, errorInfo } from "@beavory/core";
import { LibsqlStorage } from "@beavory/libsql";

const directory = await mkdtemp(join(tmpdir(), "beavory-typesafe-"));
const filename = join(directory, "state.db");
const requests: Record<string, any>[] = [];
const exampleError: unknown = new TypeSafeAPIError(
  429,
  { detail: "busy" },
  "fixture-request",
);
assert.equal(BeavoryError.isInstance(exampleError), true);
assert.ok(TypeSafeAPIError.isInstance(exampleError));
assert.equal(exampleError.status, 429);
assert.equal(errorInfo(exampleError).source, "provider");
let serverFailure: unknown;
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/systemone");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, "Bearer local-test-key");
    assert.equal(request.headers["content-type"], "application/json");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    assert.deepEqual(Object.keys(body).sort(), ["model", "questions", "state"]);
    response.writeHead(200, { "content-type": "application/json" });
    if (body.state === "slow-body") {
      response.write('{"model":'); // Keep the body open; the client timeout must cover reading it.
      return;
    }
    response.end(
      JSON.stringify({
        model: body.model,
        answers: body.questions.allowed
          ? { allowed: { type: "noul", noul: 0.1 } }
          : {
            route: {
              type: "choice",
              choice: "billing",
              confidence: 0.9,
              probabilities: { billing: 0.9, engineering: 0.1 },
            },
          },
        usage: { input_tokens: 20, output_tokens: 5 },
      }),
    );
  } catch (error) {
    serverFailure = error;
    response.writeHead(500);
    response.end("Fixture assertion failed");
  }
});
await new Promise<void>((done, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", done);
});
const address = server.address();
assert.ok(address && typeof address === "object");
try {
  const database = new Database(filename);
  const backend = await new LibsqlStorage({ database }).state();
  try {
    const client = new TypeSafe({
      apiKey: "local-test-key",
      baseURL: `http://127.0.0.1:${address.port}`,
      model: "jev-guard",
      maxRetries: 0,
      records: createRecords(backend.records),
    });
    const guard = await client.generate(
      {
        state: {
          bash: "rm config.json",
          policy: "Do not delete configuration files",
        },
        questions: {
          allowed: {
            type: "noul",
            instructions: "Does this comply with policy?",
          },
        },
      },
      {
        id: "guard-1",
        scope: { userId: "u" },
        metadata: { toolExecutionId: "execution-1" },
      },
    );
    assert.equal(guard.answers.allowed.noul, 0.1);
    const router = await client.generate(
      {
        model: "jev-router",
        state: ["charged twice"],
        questions: {
          route: {
            type: "choice",
            criteria: { billing: "Payments", engineering: "Errors" },
          },
        },
      },
      { scope: { userId: "u" }, metadata: { task: "routing" } },
    );
    assert.equal(router.answers.route.choice, "billing");
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.model, "jev-guard");
    assert.equal(requests[1]!.model, "jev-router");
    assert.deepEqual(await backend.threads.list(), []);
    const shortTimeout = new TypeSafe({
      apiKey: "local-test-key",
      baseURL: `http://127.0.0.1:${address.port}`,
      model: "jev-test",
      timeout: 30,
      maxRetries: 0,
    });
    await assert.rejects(
      shortTimeout.generate({
        state: "slow-body",
        questions: { allowed: { type: "noul" } },
      }),
      (error: unknown) =>
        error instanceof Error &&
        ["TimeoutError", "AbortError"].includes(error.name),
    );
  } finally {
    await backend.close();
    database.close();
  }
  const reopenedDatabase = new Database(filename);
  const reopened = await new LibsqlStorage({ database: reopenedDatabase }).state();
  try {
    const records = createRecords(reopened.records);
    records.define(typesafeCalls);
    const stored = await records.get(typesafeCalls, "guard-1", {
      scope: { userId: "u" },
    });
    assert.ok(stored);
    const data = stored.data;
    assert.deepEqual(data.metadata, { toolExecutionId: "execution-1" });
    assert.equal(data.status, "completed");
    assert.equal(data.attemptCount, 1);
    assert.equal(data.response?.answers.allowed?.type, "noul");
    assert.deepEqual(data.response?.answers.allowed, { type: "noul", noul: 0.1 });
    assert.equal(
      await records.get(typesafeCalls, "guard-1", {
        scope: { userId: "other" },
      }),
      null,
    );
    assert.equal(
      (await records.list(typesafeCalls, { scope: { userId: "u" } })).items
        .length,
      2,
    );
  } finally {
    await reopened.close();
    reopenedDatabase.close();
  }
  if (serverFailure) throw serverFailure;
} finally {
  server.closeAllConnections();
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done())),
  );
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
  await rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  }).catch((error: NodeJS.ErrnoException) => {
    // shortcut: libsql 0.5.x may retain Windows test files until process exit; remove when the driver fixes close.
    if (process.platform !== "win32" || error.code !== "EBUSY") throw error;
  });
}
