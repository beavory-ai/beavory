---
title: Recover an edit
description: "Find out what happened when the process stopped during a write."
---

# Recover an edit

If your process stops in the middle of an edit, the file may or may not have changed.

## Recover an interrupted edit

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

The `edit_file` callback receives `{ toolExecutionId, path, edits }`, and the `apply_patch` callback `{ toolExecutionId, patch }`. Before calling it, the tool checks that the target files can still be resolved; if not, the outcome is `unknown` without asking. What each answer does:

| Answer | Effect |
| --- | --- |
| `completed` | The write landed. Beavory restores the tool result and continues the original run. For `apply_patch`, return `{ status: "completed", paths }` listing every path in the patch, written as in the patch with `/`. A missing path makes the answer `unknown`. |
| `safeToRetry` | The write did not land and the original arguments can run again. Beavory runs the tool once more and continues. For `apply_patch`, return `{ status: "safeToRetry" }`. |
| `unknown` | Nobody knows. Beavory cancels the run and records that the write may have been applied. The next message starts a new run on the same Thread. Return this for a partly applied patch. |

Without a callback, an interrupted write is always `unknown`. `read_file` and `exec_command` have no recovery: a run interrupted while they ran is cancelled with the reason `ToolOutcomeUnknown`, since a command may have changed things Beavory cannot check. [Recover after a crash](../../docs/sessions/recovery.md) explains recovery for the rest of the run.
