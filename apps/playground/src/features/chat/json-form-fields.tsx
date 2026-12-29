import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { FORM_VALUE, type FormField, type FormValues, type JsonForm } from "@/lib/json-form";
import { json } from "@/lib/format";

const SELECT_CLASS = "h-8 w-full rounded-lg border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";
const YES_NO = [["Yes", true], ["No", false]] as const;

interface Props { form: JsonForm; values: FormValues; onChange: (values: FormValues) => void; jsonLabel: string }

/**
 * The inputs for a JSON Schema; a `confirm` form has none, because its buttons are the answer. `readForm` checks them, not
 * the browser, which cannot point at a field inside a closed section.
 */
export function JsonFormFields({ form, values, onChange, jsonLabel }: Props) {
  const id = useId();
  const set = (path: string, value: unknown) => onChange({ ...values, [path]: value });
  if (form.kind === "confirm") return null;
  if (form.kind === "json") return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{jsonLabel}</Label>
      <Textarea id={id} aria-required spellCheck={false} className="font-mono" value={String(values[FORM_VALUE] ?? "")} onChange={event => set(FORM_VALUE, event.target.value)} />
    </div>
  );
  return form.fields.map(field => (
    <div key={field.path} className="flex flex-col gap-1.5">
      <Label htmlFor={id + field.path}>{field.label}{!field.required && <span className="font-normal text-muted-foreground">optional</span>}</Label>
      <FieldInput id={id + field.path} field={field} value={values[field.path]} onChange={value => set(field.path, value)} />
      {field.description && <p id={id + field.path + "-help"} className="text-xs text-muted-foreground">{field.description}</p>}
    </div>
  ));
}

function FieldInput({ id, field, value, onChange }: { id: string; field: FormField; value: unknown; onChange: (value: unknown) => void }) {
  const described = field.description ? id + "-help" : undefined;
  if (field.kind === "text" || field.kind === "number") return (
    <Input id={id} aria-describedby={described} inputMode={field.kind === "number" ? "decimal" : undefined} aria-required={field.kind === "number" && field.required}
      value={String(value ?? "")} onChange={event => onChange(event.target.value)} />
  );
  // A yes or no must be chosen, never sent because nobody touched it.
  const options = "options" in field ? field.options.map(option => [typeof option === "string" ? option : json(option), option] as const) : YES_NO;
  const selected = options.findIndex(([, option]) => option === value);
  return (
    <select id={id} aria-describedby={described} className={SELECT_CLASS} aria-required={field.required} value={selected < 0 ? "" : selected}
      onChange={event => onChange(event.target.value === "" ? undefined : options[Number(event.target.value)]![1])}>
      <option value="">Choose</option>
      {options.map(([label], index) => <option key={index} value={index}>{label}</option>)}
    </select>
  );
}
