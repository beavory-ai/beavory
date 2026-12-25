import { expect, it } from "vitest";
import { createLibsqlBackend } from "@beavory/libsql";
import { COMMIT_CRASHES, HOOK_CRASHES, runCrashes } from "../../packages/core/test/engine/crash-matrix.js";
import { createTestDatabase } from "../../plugins/database/libsql/test/database-fixture.js";

it.each(["plain", "one tool", "two parallel tools"] as const)("recovers a process lost at any point over SQLite: %s", async (name) => {
  let cases = 0;
  let database: ReturnType<typeof createTestDatabase> | undefined;
  const createStore = () => {
    // The case before is over. The native driver can end the process when many databases are closed together (Windows).
    database?.close();
    return createLibsqlBackend({ database: database = createTestDatabase(":memory:") });
  };
  for (const at of [...COMMIT_CRASHES, ...HOOK_CRASHES])
    cases += await runCrashes(name, at, createStore);
  expect(cases).toBeGreaterThan(0);
});
