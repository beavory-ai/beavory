import { it, vi } from "vitest";
import { Cell, cases, endsAtEveryGate } from "./abort-sweep.js";

const storage = vi.hoisted(() => ({ adopt: <T>(backend: T): T => backend }));
vi.mock("../src/state/memory-backend.js", async (original) => {
  const { createMemoryBackend } = await original<typeof import("../src/state/memory-backend.js")>();
  return { createMemoryBackend: () => storage.adopt(createMemoryBackend()) };
});
storage.adopt = (backend) => Cell.adopt(backend as never) as never;

it.each(cases("standalone", ["start", "resume", "waiting"]))("ends a standalone Agent's execution at every gate ($phase, $by)", ({ phase, actions }) => endsAtEveryGate("standalone", phase, actions));
