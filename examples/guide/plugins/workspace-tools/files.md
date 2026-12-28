---
title: Files
description: "Read, edit and create files, and recover an edit that was cut off."
---
# Files

Three tools work with files. They differ in how much they change at once.

## Read files

`read_file` takes `{ path, startLine?, limit? }` and returns `{ text, nextLine }`:

```json
{ "path": "src/orders.ts", "startLine": 40, "limit": 20 }
```

A page holds at most 2,000 lines or 50 KiB, whichever comes first, and always ends at a complete line. `limit` can only lower the line count. Line endings are kept as they are in the file. When the file has more lines, `nextLine` is the line to pass as `startLine` next; at the end of the file it is `null`. The tool description tells the model this, so it pages through long files by itself. Reading the next page of a large file seeks to where the last page stopped instead of scanning from the start.

`read_file` reads UTF-8 text only. A binary file, a PDF or a file containing NUL bytes fails with `InvalidRead`, and so does a single line longer than 50 KiB, with its line number. Several `read_file` calls in one turn run at the same time.

## Edit one file

`edit_file` takes a path and a list of replacements for one existing file:

```json
{
  "path": "src/orders.ts",
  "edits": [
    { "oldText": "const status = \"pending\";", "newText": "const status = \"paid\";" },
    { "oldText": "// TODO: remove\n", "newText": "" }
  ]
}
```

Every `oldText` is matched against the original file, not against the result of earlier replacements, so the order of edits does not matter. The rules the tool enforces:

- Each `oldText` must appear exactly once. Not found fails with `Edit 1 text was not found`; found twice fails with `Edit 1 text is ambiguous`. The model can retry with more surrounding text to make the match unique.
- Spans must not overlap. An empty `newText` deletes the span.
- An edit that changes nothing fails with `No changes made`.
- Matching treats LF and CRLF alike, and replacements use the file's own line endings. A byte order mark and every byte outside the replaced spans stay as they were.
- The file must exist. Use `apply_patch` to create files.

## Create and change several files

`apply_patch` takes one `patch` string that can create files and update existing ones in a single call, and returns `{ paths }`, the files it wrote:

```text
*** Begin Patch
*** Update File: src/orders.ts
@@
 export function settle(order) {
-  order.status = "pending";
+  order.status = "paid";
 }
*** Add File: test/orders.test.ts
+import { settle } from "../src/orders.js";
*** End Patch
```

- `*** Add File: <path>` creates a file from the `+` lines that follow. Missing parent directories are created. The file must not exist yet.
- `*** Update File: <path>` changes an existing file with one or more `@@` hunks. In a hunk, lines starting with a space are unchanged context, `-` lines are removed and `+` lines are added. Context and removed lines must match the file exactly and in one place only; otherwise the patch fails with `Patch context was not found` or `Patch context is ambiguous`. Hunks apply in order, top to bottom.
- A patch cannot name the same file twice, or a file and a path inside it.

The tool reads and checks every change before it writes anything, so a mistake in the third file leaves the first two untouched. If a disk error stops it after some files were written, it fails with `PatchWriteFailed` and the message names the files already written, so the model knows what changed.

### Choosing between edit_file and apply_patch

| | `edit_file` | `apply_patch` |
| --- | --- | --- |
| Files per call | One existing file | Several, new and existing |
| How a change is located | Unique text anywhere in the file | Exact context lines around the change |
| Creates files | No | Yes, with parent directories |
| Suits models that | Quote the text they replace | Write diffs in the `*** Begin Patch` format |

Both are on by default. Turn one off if your model handles the other better.

## What the model sees when a file tool fails

A failing file tool does not end the run. The model receives the error message as the tool result, such as `Tool failed: Edit 1 text was not found: src/orders.ts`, and can try again. The error codes, on `BeavoryWorkspaceError`, are `InvalidPath`, `InvalidRead`, `InvalidEdit`, `InvalidPatch` and `PatchWriteFailed`. Disk errors keep their code (`ENOENT`, `EACCES`, `ENOSPC` and similar) and lose the host path Node adds to the message. With a sandbox whose project path differs on the host, paths in messages use the sandbox form.

## How writes stay consistent

Each file is written to a temporary file next to it and then moved into place, so other programs never see a half-written file. A new file is published with a hard link, so it cannot replace a file created at the same moment. On filesystems without hard links (FAT, exFAT, some network shares) a new file is created exclusively and written in place, so a reader may briefly see it partly written. An edited file keeps its permission bits. On Windows that means only the read-only attribute: an edit clears the hidden and system attributes.

Writes are also ordered:

- `apply_patch`, `edit_file` and `exec_command` are **exclusive** tools. When the model asks for several calls in one turn, each of these runs alone, so a command never sees a file in the middle of an edit, and two edits never interleave. `read_file` calls run together.
- All write tools that use the same project directory share one write queue in your process, even across Controllers. With a named sandbox, all write tools that use the same `DockerSandbox` object do. Other programs writing to the project at the same time are not coordinated.
- A cancelled run stops a write at the next check before a file is published. Files a patch already published stay written.

## Recover an edit

If your process stops in the middle of an edit, the file may or may not have changed.

If your process stops while `edit_file` or `apply_patch` is writing, Beavory cannot know whether the write landed. With [persistent storage](../../integrations/storage.md), the conversation survives the restart, and `session.recover({ streamId })` continues it. For a tool that was running, recovery asks the tool what happened. Workspace's write tools pass that question to a `reconcile` callback you provide, because only you (or a person looking at the file) can tell:

```ts
import { WorkspacePlugin, type EditRecoveryDecision, type PatchRecoveryDecision } from "@beavory/workspace";

const editDecisions = new Map<string, EditRecoveryDecision>();
const patchDecisions = new Map<string, PatchRecoveryDecision>();

const workspace = new WorkspacePlugin({
  sandbox,
  tools: {
    edit_file: {
      reconcile: ({ toolExecutionId }) => editDecisions.get(toolExecutionId) ?? "unknown",
    },
    apply_patch: {
      reconcile: ({ toolExecutionId }) => patchDecisions.get(toolExecutionId) ?? { status: "unknown" },
    },
  },
});

// After the restart, once a person confirmed the interrupted edit landed:
editDecisions.set(toolExecutionId, "completed");
const thread = await session.thread.get(session.thread.getId()!);
const { activeStreamId } = await thread!.snapshot();
if (activeStreamId) await session.recover({ streamId: activeStreamId });
```

The `edit_file` callback receives `{ toolExecutionId, path, edits, scope }`, and the `apply_patch` callback `{ toolExecutionId, patch, scope }`. `scope` is that of the Session, so with [a sandbox per user](index.md#give-every-user-their-own-computer) it tells whose file it was; ignore it when your app has one user. Before calling it, the tool checks that the target files can still be resolved; if not, the outcome is `unknown` without asking. What each answer does:

| Answer | Effect |
| --- | --- |
| `completed` | The write landed. Beavory restores the tool result and continues the original run. For `apply_patch`, return `{ status: "completed", paths }` listing every path in the patch, written as in the patch with `/`. A missing path makes the answer `unknown`. |
| `safeToRetry` | The write did not land and the original arguments can run again. Beavory runs the tool once more and continues. For `apply_patch`, return `{ status: "safeToRetry" }`. |
| `unknown` | Nobody knows. Beavory cancels the run and records that the write may have been applied. The next message starts a new run on the same Thread. Return this for a partly applied patch. |

Without a callback, an interrupted write is always `unknown`. `read_file` and `exec_command` have no recovery: a run interrupted while they ran is cancelled with the reason `ToolOutcomeUnknown`, since a command may have changed things Beavory cannot check. [Recover after a crash](../../docs/sessions/errors-and-retries.md#recover-after-a-crash) explains recovery for the rest of the run.
