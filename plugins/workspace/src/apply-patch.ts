import { defineTool, type ReconcileResult } from "@beavory/core/tool";
import { z } from "zod";
import { invalidConfiguration, invalidPatch } from "./errors.js";
import { applyPatch, findPatchTargets } from "./files/patch.js";
import { RECOVERY } from "./recovery.js";
import { FileRoot, FileWriteQueue, type FileLocation } from "./workspace.js";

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
  }) => PatchRecoveryDecision | Promise<PatchRecoveryDecision>;
}

export function createApplyPatch({ reconcilePatch, ...location }: ApplyPatchOptions) {
  if (reconcilePatch !== undefined && typeof reconcilePatch !== "function")
    invalidConfiguration("reconcilePatch must be a function");
  const workspace = new FileRoot(location);
  const writes = new FileWriteQueue(workspace);
  // File headers are the only patch lines that start with "***"; hunk lines start with a space, - or +.
  const hostPatch = (patch: string) => patch.split("\n").map((line) =>
    line.replace(FILE_HEADER, (_line, header: string, path: string, end: string) => header + workspace.toHost(path) + end)).join("\n");
  return defineTool({
    name: APPLY_PATCH,
    exclusive: true,
    description: "Create or edit workspace files. " + PATCH_INSTRUCTIONS,
    inputSchema: z.object({ patch: z.string().min(1) }),
    outputSchema: z.object({ paths: z.array(z.string()) }),
    async execute({ patch }, { signal }) {
      signal.throwIfAborted();
      if (!patch.isWellFormed()) invalidPatch("Patch must be UTF-8 text");
      const paths = await writes.run(signal, (root, check) => applyPatch(root, hostPatch(patch), check));
      return { paths };
    },
    recovery: {
      idempotencyKey: (_input, { id }) => id,
      async reconcile({ id, input: { patch } }) {
        if (!reconcilePatch || !patch.isWellFormed()) return { status: RECOVERY.UNKNOWN };
        const paths = await writes.run(undefined, (root) => findPatchTargets(root, hostPatch(patch))).catch(() => []);
        if (!paths.length) return { status: RECOVERY.UNKNOWN };
        const decision = await reconcilePatch({ toolExecutionId: id, patch });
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
