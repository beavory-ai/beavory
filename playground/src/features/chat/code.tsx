import { memo, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine, CodeBlockTitle,
} from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { Pretty } from "@/features/chat/pretty";
import { json } from "@/lib/format";
import { dataOf } from "@/lib/pretty";

/** Longer text makes the page slow, so it needs a click. */
const MAX_SHOWN_CHARS = 100_000;
const MAX_HIGHLIGHTED_CHARS = 20_000;

export const Code = memo(function Code({ value, language, title, bare = false, tall = false }: { value: string; language?: string; title?: string; /** Without its head, below another one. */ bare?: boolean; /** As long as it is. */ tall?: boolean }) {
  const [all, setAll] = useState(false);
  const cut = !all && value.length > MAX_SHOWN_CHARS;
  const shown = cut ? value.slice(0, MAX_SHOWN_CHARS) : value;
  return (
    <CodeBlock size="sm" className="min-w-0 max-w-full bg-card">
      {!bare && <CodeBlockHeader>
        <CodeBlockTitle>{title ?? language ?? "text"}</CodeBlockTitle>
        <CodeBlockActions><CodeBlockCopyButton value={value} /></CodeBlockActions>
      </CodeBlockHeader>}
      <CodeBlockContent wrap className={tall ? "" : "max-h-80 overflow-auto"} aria-label={title ?? "Code"}>
        {language && shown.length <= MAX_HIGHLIGHTED_CHARS ? <Highlighted value={shown} language={language} /> : shown}
      </CodeBlockContent>
      {cut && <Button variant="link" size="sm" onClick={() => setAll(true)}>Show all</Button>}
    </CodeBlock>
  );
});

function Highlighted({ value, language }: { value: string; language: string }) {
  return useHighlightedCode(value, language).map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>);
}

/** Something to read, as wide and as long as it is. Only code and JSON have a frame. */
function Titled({ title, value, choice, children }: { title: string; value: string; choice?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={title} className="flex min-w-0 flex-col gap-1.5 text-sm">
      <div className="flex min-h-6 items-center gap-1"><span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{title}</span>{choice}<CodeBlockCopyButton value={value} /></div>
      {children}
    </div>
  );
}

/** A text as it is, not code. */
export const PlainText = memo(function PlainText({ title, value }: { title: string; value: string }) {
  return value.length > MAX_SHOWN_CHARS ? <Code title={title} value={value} /> : <Titled title={title} value={value}><Pretty value={value} /></Titled>;
});

const VIEWS = ["Pretty", "JSON"] as const;
export function ViewChoice({ of, view, onView }: { of: string; view: DataView; onView: (view: DataView) => void }) {
  return (
    <div role="group" aria-label={`View of ${of}`} className="flex rounded-md bg-muted p-0.5">
      {VIEWS.map(name => <button key={name} type="button" aria-pressed={view === name} onClick={() => onView(name)} className="rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs">{name}</button>)}
    </div>
  );
}
/** Data to read, or as the JSON it is. A schema starts as JSON: its names and values are not somebody's data. */
export type DataView = (typeof VIEWS)[number];
/** `only`: one view, where something around it has the choice. */
export function Json({ value, title, schema = false, only }: { value: unknown; title: string; schema?: boolean; only?: DataView }) {
  const [picked, setView] = useState<DataView>(schema ? "JSON" : "Pretty"), view = only ?? picked;
  // State events bring equal values as new objects, so the text decides whether there is something to draw.
  const text = useMemo(() => typeof value === "string" ? value : json(value), [value]), plain = typeof value === "string";
  const data = useMemo(() => dataOf(plain ? text : JSON.parse(text || "null")), [plain, text]);
  // A text that holds no data has one view, and data that is too long to draw as well.
  const two = typeof data === "object" && data !== null && text.length <= MAX_SHOWN_CHARS;
  const pretty = useMemo(() => <Pretty value={data} />, [data]), code = plain && data !== value ? json(data) : text;
  if (plain && data === value) return <PlainText title={title} value={text} />;
  return <Titled title={title} value={code} choice={two && !only && <ViewChoice of={title} view={view} onView={setView} />}>{two && view === "Pretty" ? pretty : <Code bare title={title} value={code} language="json" />}</Titled>;
}
