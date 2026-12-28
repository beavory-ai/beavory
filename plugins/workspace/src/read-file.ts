import { createTool } from "@beavory/core/tool";
import { z } from "zod";
import { invalidPath } from "./errors.js";
import { runFileOperation } from "./files/failure.js";
import { readFile } from "./files/read.js";
import type { ScopedSandboxes } from "./scoped-sandboxes.js";
import { fileRoots, type FileLocation } from "./workspace.js";

export const READ_FILE = "read_file";
const FIRST_LINE = 1;
const MAX_PAGE_LINES = 2_000;

export function createReadFile(location: FileLocation, sandboxes?: ScopedSandboxes) {
  const withRoot = fileRoots(location, sandboxes);
  return createTool({
    name: READ_FILE,
    description:
      "Read complete lines from a UTF-8 text file in the workspace. " +
      "If nextLine is a number and you need more of the file, call again with the same path and set startLine to nextLine. " +
      "If nextLine is null, you have reached the end of the file.",
    inputSchema: z.object({
      path: z.string().min(1).describe("Workspace-relative file path"),
      startLine: z.int().positive().optional().describe("First line to read, counted from 1"),
      limit: z.int().positive().optional().describe(`Maximum lines to read, defaults to and is capped at ${MAX_PAGE_LINES}`),
    }),
    outputSchema: z.object({ text: z.string(), nextLine: z.int().nullable() }),
    async execute({ path, startLine = FIRST_LINE, limit = MAX_PAGE_LINES }, { signal, toolExecutionId }) {
      signal.throwIfAborted();
      if (!path.isWellFormed()) invalidPath(`Expected a valid path: ${path}`);
      return withRoot(toolExecutionId, signal, (workspace) => runFileOperation(signal, (check) =>
        readFile(workspace.root, workspace.toHost(path), startLine, Math.min(limit, MAX_PAGE_LINES), check),
        workspace));
    },
  });
}
