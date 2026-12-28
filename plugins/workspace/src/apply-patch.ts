import type { Scope } from "@beavory/core";
import { createTool, type ReconcileResult } from "@beavory/core/tool";
import { z } from "zod";
import { invalidConfiguration, invalidPatch } from "./errors.js";
import { applyPatch, findPatchTargets } from "./files/patch.js";
import { RECOVERY } from "./recovery.js";
import type { ScopedSandboxes } from "./scoped-sandboxes.js";
import { fileRoots, FileWriteQueue, type FileLocation, type FileRoot } from "./workspace.js";

export const APPLY_PATCH = "apply_patch";
const PATCH_INSTRUCTIONS = "Supply a patch bounded by *** Begin Patch and *** End Patch. " +
  "Use *** Add File: <path> with + lines for new files, or *** Update File: <path> with @@ hunks and exact context, - and + lines. " +
  "Use relative paths and include enough context to locate each change uniquely.";

// Matched per "\n"-split line, as the patch parser splits; the m flag would also break at \r, U+2028 and U+2029.
const FILE_HEADER = /^(\*\*\* (?:Add|Update) File: )(.*?)(\r?)$/;

export type PatchRecoveryDecision =
  | { status: typeof RECOVERY.COMPLETED; paths: readonly string[] }
  | Exclude<ReconcileResult, { status: typeof RECOVERY.COMPLETED }>;

export interface ApplyPatchOptions extends FileLocation {
  reconcilePatch?: (request: {
    readonly toolExecutionId: string;
    readonly patch: string;
    /** The scope of the Session or run that made the call, such as its user; `{}` without one. */
    readonly scope: Scope;
  }) => PatchRecoveryDecision | Promise<PatchRecoveryDecision>;
}

export function createApplyPatch({ reconcilePatch, ...location }: ApplyPatchOptions, sandboxes?: ScopedSandboxes) {
  if (reconcilePatch !== undefined && typeof reconcilePatch !== "function")
    invalidConfiguration("reconcilePatch must be a function");
  const withRoot = fileRoots(location, sandboxes);
  // File headers are the only patch lines that start with "***"; hunk lines start with a space, - or +.
  const hostPatch = (workspace: FileRoot, patch: string) => patch.split("\n").map((line) =>
    line.replace(FILE_HEADER, (_line, header: string, path: string, end: string) => header + workspace.toHost(path) + end)).join("\n");
  return createTool({
    name: APPLY_PATCH,
    exclusive: true,
    description: "Create or edit workspace files. " + PATCH_INSTRUCTIONS,
    inputSchema: z.object({ patch: z.string().min(1) }),
    outputSchema: z.object({ paths: z.array(z.string()) }),
    async execute({ patch }, { signal, toolExecutionId }) {
      signal.throwIfAborted();
      if (!patch.isWellFormed()) invalidPatch("Patch must be UTF-8 text");
      const paths = await withRoot(toolExecutionId, signal, (workspace) =>
        new FileWriteQueue(workspace).run(signal, (root, check) => applyPatch(root, hostPatch(workspace, patch), check)));
      return { paths };
    },
    recovery: {
      idempotencyKey: (_input, { id }) => id,
      async reconcile({ id, input: { patch }, scope }) {
        if (!reconcilePatch || !patch.isWellFormed()) return { status: RECOVERY.UNKNOWN };
        const paths = await withRoot(id, undefined, (workspace) =>
          new FileWriteQueue(workspace).run(undefined, (root) => findPatchTargets(root, hostPatch(workspace, patch))), scope).catch(() => []);
        if (!paths.length) return { status: RECOVERY.UNKNOWN };
        const decision = await reconcilePatch({ toolExecutionId: id, patch, scope });
        if (decision?.status === RECOVERY.SAFE_TO_RETRY) return { status: RECOVERY.SAFE_TO_RETRY };
        if (
          decision?.status === RECOVERY.COMPLETED &&
          Array.isArray(decision.paths) &&
          decision.paths.length === paths.length
        ) {
          const confirmed = new Set(decision.paths);
          if (paths.every((path) => confirmed.has(path)))
            return { status: RECOVERY.COMPLETED, output: { paths } };
        }
        return { status: RECOVERY.UNKNOWN };
      },
    },
  });
}
