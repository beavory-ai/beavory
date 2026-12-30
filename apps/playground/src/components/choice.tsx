import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface Props {
  value: string; onChange: (value: string) => void;
  options: readonly (readonly [value: string, text: string])[];
  /** Its name, unless a label points at `id`. */
  label?: string; id?: string; describedBy?: string; required?: boolean; className?: string;
}

/** One of a few values. */
export function Choice({ value, onChange, options, label, id, describedBy, required, className }: Props) {
  return (
    <Select items={options.map(([value, label]) => ({ value, label }))} value={value} onValueChange={next => { if (next !== null) onChange(next); }}>
      <SelectTrigger id={id} aria-label={label} aria-describedby={describedBy} aria-required={required} className={"bg-background " + (className ?? "")}><SelectValue /></SelectTrigger>
      <SelectContent align="start" alignItemWithTrigger={false} className="w-auto max-w-(--available-width) min-w-(--anchor-width)">
        {options.map(([value, text]) => <SelectItem key={value} value={value}>{text}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
