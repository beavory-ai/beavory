import { resolve } from "node:path";
import type { Sandbox } from "@tessar/sandbox";
import { invalidConfiguration } from "./errors.js";
import { runFileOperation, type Cancellation, type FileResult, type NativeFileSystem, type WorkspaceRoot } from "./native.js";
import { toHost, toSandbox } from "./paths.js";

const pendingWrites = new Map<string, Promise<void>>();

export function resolveWorkspaceRoot(root: string): string {
  if (typeof root !== "string" || !root.trim())
    invalidConfiguration("A workspace root is required");
  return resolve(root);
}

/** Where a file tool works: on the host from root, or on the host side of a local sandbox. Set exactly one of root and sandbox. */
export interface FileLocation {
  root?: string;
  sandbox?: Sandbox;
  /** Reject paths that resolve outside root, including through links. Defaults to true with a sandbox. */
  confine?: boolean;
}

export function validateSandbox(sandbox: Sandbox): void {
  if (sandbox === null || typeof sandbox !== "object" || typeof sandbox.spawn !== "function"
    || typeof sandbox.start !== "function")
    invalidConfiguration("sandbox must implement the Sandbox interface");
  if (sandbox.location !== "local")
    invalidConfiguration("Workspace does not support remote sandboxes: its file tools need the project directory on the host");
  if (typeof sandbox.hostRoot !== "string" || !sandbox.hostRoot.trim())
    invalidConfiguration("A local sandbox must report hostRoot");
}

/** Resolves the host root and the path translation between the model's paths and host paths. */
export class FileRoot {
  readonly root: WorkspaceRoot;
  /** The sandbox root and the resolved host root, when a sandbox is used. */
  readonly #paths?: { root: string; hostRoot: string };

  constructor({ root, sandbox, confine }: FileLocation) {
    if ((root === undefined) === (sandbox === undefined))
      invalidConfiguration("Workspace file tools need exactly one of root or sandbox");
    if (sandbox !== undefined) validateSandbox(sandbox);
    if (confine !== undefined && typeof confine !== "boolean") invalidConfiguration("confine must be a boolean");
    this.root = { path: resolveWorkspaceRoot(sandbox ? sandbox.hostRoot! : root!), confine: confine ?? sandbox !== undefined };
    if (sandbox) this.#paths = { root: sandbox.root, hostRoot: this.root.path };
  }

  /** A path the model gave, as the host sees it. */
  toHost(path: string): string {
    return this.#paths ? toHost(path, this.#paths) : path;
  }

  /** A host path or message, as the model sees it. */
  toModel(text: string): string {
    return this.#paths ? toSandbox(text, this.#paths) : text;
  }
}

export class FileWriteQueue {
  readonly #root: FileRoot;
  readonly #key: string;

  constructor(root: FileRoot) {
    this.#root = root;
    this.#key = process.platform === "win32" ? root.root.path.toLowerCase() : root.root.path;
  }

  run(
    signal: AbortSignal | undefined,
    operation: (root: WorkspaceRoot, binding: NativeFileSystem, token: Cancellation) => Promise<FileResult>,
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const work = (pendingWrites.get(this.#key) ?? Promise.resolve()).then(async () =>
      (await runFileOperation(signal, (binding, token) => operation(this.#root.root, binding, token), this.#root))
        .paths.map((path) => this.#root.toModel(path)),
    );
    const settled = work.then(() => { }, () => { });
    pendingWrites.set(this.#key, settled);
    return work.finally(() => {
      if (pendingWrites.get(this.#key) === settled) pendingWrites.delete(this.#key);
    });
  }
}
