import { expect, it } from "vitest";
import { createLibsqlBackend } from "@tessar/libsql";
import { COMMIT_CRASHES, HOOK_CRASHES, runCrashes } from "../../packages/core/test/engine/crash-matrix.js";
import { createTestDatabase } from "../../plugins/database/libsql/test/database-fixture.js";

it.each(["plain", "one tool", "two parallel tools"] as const)("recovers a process lost at any point over SQLite: %s", async (name) => {
  let cases = 0;
  for (const at of [...COMMIT_CRASHES, ...HOOK_CRASHES])
    cases += await runCrashes(name, at, () => createLibsqlBackend({ database: createTestDatabase(":memory:") }));
  expect(cases).toBeGreaterThan(0);
});
