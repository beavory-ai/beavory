import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const RUNNER = fileURLToPath(new URL("../src/boot.ts", import.meta.url));

test("reports the required Firecracker boot artifacts", () => {
  const result = spawnSync(process.execPath, [RUNNER], { encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("<firecracker> <linux-kernel> <rootfs.ext4>");
});

test("rejects an unsupported host or a missing artifact before boot", () => {
  const result = spawnSync(process.execPath, [RUNNER, RUNNER, "/proc/self/no-guest-kernel", RUNNER], {
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    process.platform === "linux" && process.arch === "x64"
      ? "guest kernel"
      : "requires a Linux x86_64 host with KVM",
  );
});
