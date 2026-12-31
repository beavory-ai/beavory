import { useState } from "react";
import { Button } from "@/components/ui/button";
import { json, visible } from "@/lib/format";

/** More rows make the page slow, so they need a click. */
const MAX_ROWS = 100;
/** Deeper than this there is no room left. */
const MAX_DEPTH = 8;
const isGroup = (value: unknown): value is object => typeof value === "object" && value !== null && Object.keys(value).length > 0;

/** Data as names and values, for people. */
export function Pretty({ value, depth = 0 }: { value: unknown; depth?: number }) {
  const [all, setAll] = useState(false);
  if (typeof value === "string") return value ? <span className="wrap-anywhere whitespace-pre-wrap">{visible(value)}</span> : <Nothing>empty text</Nothing>;
  if (typeof value !== "object" || value === null) return value === null || value === undefined ? <Nothing>null</Nothing> : <code className="tabular-nums">{String(value)}</code>;
  if (!isGroup(value)) return <Nothing>{Array.isArray(value) ? "empty list" : "empty"}</Nothing>;
  if (depth === MAX_DEPTH) return <code className="wrap-anywhere whitespace-pre-wrap">{json(value)}</code>;
  const rows = Object.entries(value), isList = Array.isArray(value);
  return (
    <dl className="flex min-w-0 flex-col gap-1.5">
      {(all ? rows : rows.slice(0, MAX_ROWS)).map(([name, item], index) => (
        <div key={name} className={isGroup(item) ? "flex min-w-0 flex-col gap-1.5" : "flex min-w-0 gap-3"}>
          <dt className={"shrink-0 wrap-anywhere text-muted-foreground " + (isList ? "min-w-4 tabular-nums" : isGroup(item) ? "" : "w-1/4 max-w-40 min-w-20")}>{isList ? index + 1 : visible(name)}</dt>
          <dd className={"min-w-0 flex-1 " + (isGroup(item) ? "border-l pl-3" : "")}><Pretty value={item} depth={depth + 1} /></dd>
        </div>
      ))}
      {!all && rows.length > MAX_ROWS && <Button variant="link" size="xs" className="self-start px-0" onClick={() => setAll(true)}>Show all {rows.length}</Button>}
    </dl>
  );
}
const Nothing = ({ children }: { children: string }) => <span className="text-muted-foreground italic">{children}</span>;
