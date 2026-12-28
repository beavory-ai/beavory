import { resolve } from "node:path";
import type { Scope } from "@beavory/core";
import type { Sandbox } from "@beavory/sandbox";
import { invalidConfiguration } from "./errors.js";
import type { WorkspaceRoot } from "./files/confine.js";
import { runFileOperation, type Check } from "./files/failure.js";
import { toHost, toSandbox } from "./paths.js";
import type { ScopedSandboxes } from "./scoped-sandboxes.js";

/** By the host's root directory, or by the remote sandbox. */
const pendingWrites = new Map<unknown, Promise<void>>();

export function resolveWorkspaceRoot(root: string): string {
  if (typeof root !== "string" || !root.trim())
    invalidConfiguration("A workspace root is required");
  return resolve(root);
}

/** Where a file tool works: on the host from root, or on the files of a sandbox. Set exactly one of root and sandbox. */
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
  if (sandbox.location === "remote") {
    const { files, root } = sandbox;
    if (typeof files?.stat !== "function" || typeof files.read !== "function" || typeof files.write !== "function")
      invalidConfiguration("A remote sandbox must provide files with stat, read and write");
    if (typeof root !== "string" || !root.startsWith("/")) invalidConfiguration("A remote sandbox must report an absolute root");
    return;
  }
  if (sandbox.location !== "local") invalidConfiguration('sandbox.location must be "local" or "remote"');
  if (typeof sandbox.hostRoot !== "string" || !sandbox.hostRoot.trim())
    invalidConfiguration("A local sandbox must report hostRoot");
}

/** The root as the file tools use it: in a remote sandbox, else on the host. */
export function fileRootPath(sandbox: Sandbox | undefined, root: string | undefined): string {
  return sandbox?.location === "remote" ? sandbox.root : resolveWorkspaceRoot(sandbox ? sandbox.hostRoot! : root!);
}

/** Resolves the host root and the path translation between the model's paths and host paths. */
export class FileRoot {
  readonly root: WorkspaceRoot;
  /** The sandbox root and the resolved host root, when a local sandbox is used. */
  readonly #paths?: { root: string; hostRoot: string };

  constructor({ root, sandbox, confine }: FileLocation) {
    if ((root === undefined) === (sandbox === undefined))
      invalidConfiguration("Workspace file tools need exactly one of root or sandbox");
    if (sandbox !== undefined) validateSandbox(sandbox);
    if (confine !== undefined && typeof confine !== "boolean") invalidConfiguration("confine must be a boolean");
    const remote = sandbox?.location === "remote";
    this.root = { path: fileRootPath(sandbox, root), confine: confine ?? sandbox !== undefined, ...(remote && { files: sandbox.files }) };
    if (sandbox && !remote) this.#paths = { root: sandbox.root, hostRoot: this.root.path };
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

/** Gives each call the root it works on: one for all, or that of the sandbox its scope has. Recovery passes the scope, as no `tool.start` told it. */
export function fileRoots(location: FileLocation, sandboxes?: ScopedSandboxes) {
  if (sandboxes)
    return <Result>(toolExecutionId: string, signal: AbortSignal | undefined, work: (workspace: FileRoot) => Promise<Result>, recovering?: Scope) => {
      const inSandbox = (sandbox: Sandbox) => work(new FileRoot({ sandbox, confine: location.confine }));
      return recovering ? sandboxes.useOnce(toolExecutionId, recovering, inSandbox) : sandboxes.use(toolExecutionId, signal, inSandbox);
    };
  const workspace = new FileRoot(location);
  return <Result>(_toolExecutionId: string, _signal: AbortSignal | undefined, work: (workspace: FileRoot) => Promise<Result>, _recovering?: Scope) => work(workspace);
}

export class FileWriteQueue {
  readonly #root: FileRoot;
  readonly #key: unknown;

  constructor(root: FileRoot) {
    this.#root = root;
    this.#key = root.root.files ?? (process.platform === "win32" ? root.root.path.toLowerCase() : root.root.path);
  }

  run(
    signal: AbortSignal | undefined,
    operation: (root: WorkspaceRoot, check: Check) => Promise<string[]>,
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const work = (pendingWrites.get(this.#key) ?? Promise.resolve()).then(async () =>
      (await runFileOperation(signal, (check) => operation(this.#root.root, check), this.#root))
        .map((path) => this.#root.toModel(path)),
    );
    const settled = work.then(() => { }, () => { });
    pendingWrites.set(this.#key, settled);
    return work.finally(() => {
      if (pendingWrites.get(this.#key) === settled) pendingWrites.delete(this.#key);
    });
  }
}
