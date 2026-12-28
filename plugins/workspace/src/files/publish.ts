import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SandboxFiles } from "@beavory/sandbox";
import type { Check } from "./failure.js";

const TEMP_PREFIX = ".beavory-patch-";
const CREATE_NEW = "wx";
/**
 * Codes from a filesystem without hard links (FAT, exFAT). On Windows, libuv reports
 * ERROR_INVALID_FUNCTION as EISDIR and ERROR_NOT_SUPPORTED as ENOTSUP.
 */
const NO_HARD_LINKS = new Set([
  "EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", ...(process.platform === "win32" ? ["EISDIR"] : []),
]);
let nextTemp = 0;

export interface PendingWrite {
  /** The path reported to the model. */
  path: string;
  target: string;
  text: string;
  /** The permission bits of the file being replaced; absent for a new file. */
  mode?: number;
  /** The disk of a remote sandbox. */
  files?: SandboxFiles;
}

type Link = (from: string, to: string) => Promise<void>;

/**
 * Creates `target` without replacing a file created meanwhile. A hard link
 * publishes the staged file atomically; filesystems without hard links get an
 * exclusive create instead, which readers may briefly see partly written.
 */
export async function createNew(temp: string, target: string, text: string, linkFile: Link = link): Promise<void> {
  try {
    await linkFile(temp, target);
    return;
  } catch (error) {
    if (!NO_HARD_LINKS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
  const file = await open(target, CREATE_NEW);
  try {
    await file.writeFile(text);
  } catch (error) {
    await file.close().catch(() => { });
    // Do not leave a partly written new file behind.
    await unlink(target).catch(() => { });
    throw error;
  }
  await file.close().catch(() => { });
}

/** Stages the text in a temporary file beside the target and publishes it, then records the path. */
export async function publish(write: PendingWrite, paths: string[], check: Check): Promise<void> {
  check();
  if (write.files) {
    // Replaces or creates the file in one step itself.
    await write.files.write(write.target, Buffer.from(write.text), { create: write.mode === undefined });
    paths.push(write.path);
    return;
  }
  const parent = dirname(write.target);
  if (write.mode === undefined) await mkdir(parent, { recursive: true });
  const temp = join(parent, `${TEMP_PREFIX}${process.pid}-${Date.now()}-${nextTemp++}`);
  const file = await open(temp, CREATE_NEW);
  try {
    try {
      await file.writeFile(write.text);
      if (write.mode !== undefined) await file.chmod(write.mode);
    } finally {
      await file.close().catch(() => { });
    }
    check();
    await (write.mode === undefined ? createNew(temp, write.target, write.text) : rename(temp, write.target));
  } catch (error) {
    await unlink(temp).catch(() => { });
    throw error;
  }
  paths.push(write.path);
  if (write.mode === undefined) await unlink(temp);
}
