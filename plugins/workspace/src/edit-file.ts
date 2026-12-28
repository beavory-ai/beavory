import type { Scope } from "@beavory/core";
import { createTool, type ReconcileResult } from "@beavory/core/tool";
import { z } from "zod";
import { invalidConfiguration, invalidPath } from "./errors.js";
import { editFile, findEditTarget } from "./files/edit.js";
import { RECOVERY } from "./recovery.js";
import type { ScopedSandboxes } from "./scoped-sandboxes.js";
import { fileRoots, FileWriteQueue, type FileLocation } from "./workspace.js";

export const EDIT_FILE = "edit_file";
const replacementSchema = z.object({
  oldText: z.string().min(1).describe("Unique text from the original file"),
  newText: z.string().describe("Replacement text, or an empty string to remove the old text"),
});
type Replacement = z.infer<typeof replacementSchema>;

export type EditRecoveryDecision = ReconcileResult["status"];

export interface EditFileOptions extends FileLocation {
  reconcileEdit?: (request: {
    readonly toolExecutionId: string;
    readonly path: string;
    readonly edits: readonly Readonly<Replacement>[];
    /** The scope of the Session or run that made the call, such as its user; `{}` without one. */
    readonly scope: Scope;
  }) => EditRecoveryDecision | Promise<EditRecoveryDecision>;
}

function editResult(path: string): string {
  return `Edited ${path}`;
}

export function createEditFile({ reconcileEdit, ...location }: EditFileOptions, sandboxes?: ScopedSandboxes) {
  if (reconcileEdit !== undefined && typeof reconcileEdit !== "function")
    invalidConfiguration("reconcileEdit must be a function");
  const withRoot = fileRoots(location, sandboxes);
  return createTool({
    name: EDIT_FILE,
    exclusive: true,
    description: "Edit an existing workspace file. Each oldText must match a unique, non-overlapping span of the original file.",
    inputSchema: z.object({
      path: z.string().min(1).describe("Workspace-relative file path"),
      edits: z.array(replacementSchema).min(1).describe("Replacements evaluated against the original file"),
    }),
    outputSchema: z.string(),
    async execute({ path, edits }, { signal, toolExecutionId }) {
      signal.throwIfAborted();
      if (!path.isWellFormed()) invalidPath(`Expected a valid path: ${path}`);
      const [edited] = await withRoot(toolExecutionId, signal, (workspace) =>
        new FileWriteQueue(workspace).run(signal, (root, check) => editFile(root, workspace.toHost(path), edits, check)));
      return editResult(edited!);
    },
    recovery: {
      idempotencyKey: (_input, { id }) => id,
      async reconcile({ id, input: { path, edits }, scope }) {
        if (!reconcileEdit || !path.isWellFormed()) return { status: RECOVERY.UNKNOWN };
        const paths = await withRoot(id, undefined, (workspace) =>
          new FileWriteQueue(workspace).run(undefined, (root) => findEditTarget(root, workspace.toHost(path))), scope).catch(() => []);
        const [existing] = paths;
        if (!existing) return { status: RECOVERY.UNKNOWN };
        const status = await reconcileEdit({ toolExecutionId: id, path: existing, edits, scope });
        if (status === RECOVERY.COMPLETED) return { status, output: editResult(existing) };
        return { status: status === RECOVERY.SAFE_TO_RETRY ? status : RECOVERY.UNKNOWN };
      },
    },
  });
}
