---
title: Suspend and resume
description: "Require approval for some of the calls a script makes, then continue the script."
---

# Suspend and resume

A script can call many tools, and some of them need a person's yes. The script pauses at that call and continues with the answer.

## Require approval for some calls

List the paths that need a person's approval in `requireApproval`:

```ts
new CodeModePlugin({
  tools: { calendar: [listEvents, createEvent], mail: [sendEmail] },
  requireApproval: ["mail.sendEmail"],
});
```

The `codemode` description then tells the model that some calls pause, and those tools' declarations carry a `/** Requires approval. */` note. When a script reaches `mail.sendEmail`, the run suspends before the tool runs, the same way as for any [tool that asks a person](../../docs/agents/tools/index.md). `agent.generate()` returns `status: "suspended"`, and the interrupt's payload is a `CodeModePending` value with the exact input the script passed:

```ts
const outcome = await agent.generate("Email Ana my schedule for today.");
console.log(outcome.status);            // "suspended"
console.log(outcome.interrupt?.payload);
// → { tool: "mail.sendEmail", input: { to: "ana@example.com", subject: "Today", body: "Standup" }, kind: "approval" }
```

Show the payload to a person and resume with `{ approved: boolean }`:

```ts
if (outcome.status === "suspended" && outcome.interrupt) {
  for await (const event of agent.stream({ resume: { interrupt: outcome.interrupt, value: { approved: true } } })) {
    // Handle events as usual.
  }
}
```

In a [Session](../../docs/sessions/index.md), call `session.resume({ interrupt, value: { approved: true } })` instead.

- **Approved:** the tool runs and the script continues. If it reaches another call that needs approval, the run pauses again.
- **Declined:** the script ends, and the model gets `{ error: { name: "CodeApprovalDeclined", message: "The call to mail.sendEmail was declined." } }` as the `codemode` result. The agent's run continues, so the model can tell the user. Calls the script made before the pause stay done.
- **Invalid answer:** anything other than exactly `{ approved: boolean }` suspends again with the same payload plus an `invalidResponse` message, so your UI can show what went wrong.

### How a paused script continues

The script's process cannot wait for hours while a person decides, and your server may restart in between. So Code Mode does not keep it: on resume, it runs the script again from the start in a new process. Every call the script made before the pause was stored with its result. On the second run those calls return their stored results without running the tool again, and the first call without a stored result is the one the person answered.

That makes one rule important: **a script that can pause must be deterministic.** It has to call tools in the same order with the same inputs on every run. The approval is stored with the exact input the person saw. If the second run reaches that call with a different input, or calls a different tool there, the script ends with `CodeReplayDiverged` and the tool does not run:

```js
// Diverges: the body is different on the second run.
await mail.sendEmail({ to: "ana@example.com", subject: "Hi", body: String(Math.random()) });
// → after approval: { error: { name: "CodeReplayDiverged", message: "The call to mail.sendEmail has a different input than when the run paused. Scripts that pause must call tools in a fixed order with fixed inputs." } }
```

The `codemode` description tells the model not to let `Date.now()` or `Math.random()` decide which calls happen. Your part:

- Tool calls made before the pause are not run again, so a tool whose data changed in the meantime does not break the replay. `codemode.search` and `codemode.describe` are different: they are not stored and answer again from the current configuration, so a custom `ToolSearch` must return the same matches for the same query.
- Do not change the Code Mode configuration while approvals are pending. Calls are stored on every resume regardless, so completed calls never run twice.

### Inner tools that suspend on their own

A tool in `tools` that asks for input itself, with `context.suspend()` and a `responseSchema` (and a `payloadSchema` if it passes a payload), pauses the script the same way. The payload then has `kind: "suspension"`, the tool's own `payload` and its `responseJsonSchema`; answer it as that tool expects. See [Tools](../../docs/agents/tools/index.md) for writing such a tool.

### What approval costs

Calls are stored only when something can pause: `requireApproval` is set or a listed tool has `resume` or `responseSchema`. Then every inner call is saved in the Thread's plugin state through Beavory's tracked effects, which writes the Thread's checkpoint twice per call. The records last as long as the Thread, so long Threads with many calls grow storage. Pending approvals survive a restart only with persistent [storage](../../integrations/storage.md).

When nothing can pause, calls run directly and nothing is stored. Then, if your process crashes while a script runs, Beavory runs `codemode` again on recovery and calls that already completed may run a second time. With stored calls, a completed call does not run again; a call that was running during the crash fails as recovery required.
