import { useState } from "react";
import type { JsonValue, State } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { Json } from "@/features/chat/code";
import { JsonFormFields } from "@/features/chat/json-form-fields";
import { errorOf, type Interrupt } from "@/lib/chat-store";
import { describeForm, FORM_VALUE, readForm, type FormValues } from "@/lib/json-form";

const ALREADY_RESUMED = "AlreadyResumed";

export function Approval({ interrupt, tools, onAnswer }: { interrupt: Interrupt; tools: State["tools"]; onAnswer: (value: JsonValue) => Promise<void> }) {
  const [values, setValues] = useState<FormValues>({}), [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const form = describeForm(interrupt.responseJsonSchema);
  const action = interrupt.actionRef as { toolExecutionId?: string; toolName?: string } | null;
  const tool = action && tools.find(({ id }) => id === action.toolExecutionId);
  const name = tool?.toolName ?? action?.toolName;
  /** The tool itself stopped to ask, instead of a plugin before it ran. */
  const asksItself = interrupt.kind === "tool-result";
  const answer = async (given: FormValues) => {
    setProblem(""); setBusy(true);
    try { await onAnswer(readForm(form, given)); }
    catch (error) {
      const { code, message } = errorOf(error);
      setProblem(code === ALREADY_RESUMED ? "Someone already answered this." : message);
    } finally { setBusy(false); }
  };
  return (
    <section aria-label="Approval" className="flex flex-col gap-3 rounded-xl border-2 border-primary bg-card p-4 text-sm">
      <h2 className="font-semibold">
        {!name ? "The agent asks you" : asksItself ? <><code className="font-mono">{name}</code> asks you</> : <>Run <code className="font-mono">{name}</code>?</>}
      </h2>
      {name && <p className="text-muted-foreground">{asksItself ? "The tool continues with your answer, for real." : "This runs the tool for real."}</p>}
      {hasContent(interrupt.payload) && <Json title={name && !asksItself ? "Details" : "Question"} value={interrupt.payload} />}
      {tool && hasContent(tool.arguments) && <Json title="Arguments" value={tool.arguments} />}
      <form className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); void answer(values); }}>
        <JsonFormFields form={form} values={values} onChange={setValues} jsonLabel="Answer as JSON" />
        {problem && <p role="alert" className="text-destructive">{problem}</p>}
        <div className="flex gap-2">
          {form.kind === "confirm" ? <>
            <Button type="button" disabled={busy} onClick={() => void answer({ [FORM_VALUE]: true })}>Approve</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => void answer({ [FORM_VALUE]: false })}>Reject</Button>
          </> : <Button type="submit" disabled={busy}>Send answer</Button>}
        </div>
      </form>
    </section>
  );
}

function hasContent(value: JsonValue): boolean { return value !== null && (typeof value !== "object" || Object.keys(value).length > 0); }
