import { spawnSync } from "node:child_process";
import { describe } from "vitest";
import { LocalSandbox } from "../src/index.js";
import { sandboxConformance } from "../src/testing/index.js";

const SUPPORTED = process.platform === "darwin" || (process.platform === "linux"
  && spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"]).status === 0);

describe.runIf(SUPPORTED)("LocalSandbox conformance", () => {
  sandboxConformance("LocalSandbox", ({ root, denyRead, allowedDomains }) => new LocalSandbox({ root, denyRead, allowedDomains }));
});
