import { spawn } from "node:child_process";
import {
  closeSync, fstatSync, mkdtempSync, openSync, realpathSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KVM_DEVICE = "/dev/kvm";
const VCPU_COUNT = 1;
const MEMORY_MIB = 128;
const LIFETIME_MS = 15_000;
// panic=1 reboots a failed guest at once instead of holding until the lifetime kill.
const BOOT_ARGS = "console=ttyS0 reboot=k panic=1";
const CONFIG_FD_PATH = "/proc/self/fd/3";
const TERMINATE_SIGNAL = "SIGKILL";

function artifact(path: string, name: string): string {
  try {
    const resolved = realpathSync(path);
    if (!statSync(resolved).isFile()) {
      throw new Error("expected a regular file");
    }
    return resolved;
  } catch (error) {
    throw new Error(`${name} ${path}: ${String(error)}`, { cause: error });
  }
}

function checkKvm(): void {
  const kvm = openSync(KVM_DEVICE, "r+");
  try {
    if (!fstatSync(kvm).isCharacterDevice()) {
      throw new Error(`${KVM_DEVICE} must be a character device`);
    }
  } finally {
    closeSync(kvm);
  }
}

async function boot(vmm: string, kernel: string, rootfs: string): Promise<void> {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("requires a Linux x86_64 host with KVM");
  }
  const program = artifact(vmm, "Firecracker binary");
  const configuration = {
    "boot-source": { kernel_image_path: artifact(kernel, "guest kernel"), boot_args: BOOT_ARGS },
    drives: [{
      drive_id: "rootfs",
      path_on_host: artifact(rootfs, "guest rootfs"),
      is_root_device: true,
      is_read_only: true,
    }],
    "machine-config": { vcpu_count: VCPU_COUNT, mem_size_mib: MEMORY_MIB },
  };
  checkKvm();

  const directory = mkdtempSync(join(tmpdir(), "beavory-sandbox-"));
  let configFd: number | undefined;
  try {
    try {
      configFd = openSync(join(directory, "firecracker.json"), "wx+", 0o600);
      writeFileSync(configFd, JSON.stringify(configuration));
    } finally {
      // Firecracker will reopen the file through fd 3. Its directory can go now.
      rmSync(directory, { recursive: true, force: true });
    }

    const child = spawn(program, ["--no-api", "--config-file", CONFIG_FD_PATH], {
      env: {},
      stdio: ["ignore", "inherit", "inherit", configFd],
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = child.kill(TERMINATE_SIGNAL);
    }, LIFETIME_MS);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          if (timedOut) {
            reject(new Error("microVM did not shut down in time"));
          } else if (code !== 0) {
            reject(new Error(`Firecracker exited with ${signal ?? code}`));
          } else {
            resolve();
          }
        });
      });
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (configFd !== undefined) {
      closeSync(configFd);
    }
  }
}

const [vmm, kernel, rootfs, ...extra] = process.argv.slice(2);
if (!vmm || !kernel || !rootfs || extra.length > 0) {
  console.error("Usage: node boot.ts <firecracker> <linux-kernel> <rootfs.ext4>");
  process.exitCode = 2;
} else {
  try {
    await boot(vmm, kernel, rootfs);
  } catch (error) {
    console.error(`beavory_sandbox: ${String(error)}`);
    process.exitCode = 1;
  }
}
