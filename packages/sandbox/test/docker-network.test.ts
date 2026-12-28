import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createNetwork } from "../src/docker/network.js";
import { Engine } from "../src/docker/engine.js";

const CASE_TIMEOUT_MS = 60_000;
// Docker's default address ranges end before this many.
const NETWORKS = 40;
const engine = new Engine(process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock");
const REACHABLE = await engine.send("GET", "/version", undefined, 2_000).then(({ status, text }) => status === 200 && JSON.parse(text).Os === "linux", () => false);

it.runIf(REACHABLE)("creates more networks than Docker's own address ranges hold, and refuses a name in use", async () => {
  const names = Array.from({ length: NETWORKS }, () => `beavory-test-${randomUUID()}`);
  try {
    for (const name of names) await createNetwork(engine, name, {});
    await expect(createNetwork(engine, names[0]!, {})).rejects.toMatchObject({ details: { status: 409 } });
  } finally {
    await Promise.all(names.map((name) => engine.remove(`/networks/${name}`)));
  }
}, CASE_TIMEOUT_MS);
