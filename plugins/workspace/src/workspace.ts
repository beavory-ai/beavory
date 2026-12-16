import { resolve } from "node:path";
import { invalidConfiguration } from "./errors.js";
import { runFileOperation, type Cancellation, type FileResult, type NativeFileSystem, type WorkspaceRoot } from "./native.js";

const pendingWrites = new Map<string, Promise<void>>();

export function resolveWorkspaceRoot(root: string): string {
  if (typeof root !== "string" || !root.trim())
    invalidConfiguration("A workspace root is required");
  return resolve(root);
}

export function confineOption(confine: unknown): boolean {
  if (confine !== undefined && typeof confine !== "boolean") invalidConfiguration("confine must be a boolean");
  return confine === true;
}

export class FileWriteQueue {
  readonly #root: WorkspaceRoot;
  readonly #key: string;

  constructor(root: string, confine?: boolean) {
    this.#root = { path: resolveWorkspaceRoot(root), confine: confineOption(confine) };
    this.#key = process.platform === "win32" ? this.#root.path.toLowerCase() : this.#root.path;
  }

  run(
    signal: AbortSignal | undefined,
    operation: (root: WorkspaceRoot, binding: NativeFileSystem, token: Cancellation) => Promise<FileResult>,
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const work = (pendingWrites.get(this.#key) ?? Promise.resolve()).then(async () =>
      (await runFileOperation(signal, (binding, token) => operation(this.#root, binding, token))).paths,
    );
    const settled = work.then(() => { }, () => { });
    pendingWrites.set(this.#key, settled);
    return work.finally(() => {
      if (pendingWrites.get(this.#key) === settled) pendingWrites.delete(this.#key);
    });
  }
}
