---
title: Files
description: "Read, edit, create and move files."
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
- All write tools that use the same project directory share one write queue in your process, even across Controllers. Other programs writing to the project at the same time are not coordinated.
- A cancelled run stops a write at the next check before a file is published. Files a patch already published stay written.
