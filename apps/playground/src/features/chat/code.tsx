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

export const Code = memo(function Code({ value, language, title, choice, pretty }: { value: string; language?: string; title?: string; choice?: React.ReactNode; pretty?: React.ReactNode }) {
  const [all, setAll] = useState(false);
  const cut = !all && value.length > MAX_SHOWN_CHARS;
  const shown = cut ? value.slice(0, MAX_SHOWN_CHARS) : value;
  return (
    <CodeBlock size="sm" className="min-w-0 max-w-full bg-card">
      <CodeBlockHeader>
        <CodeBlockTitle>{title ?? language ?? "text"}</CodeBlockTitle>
        <CodeBlockActions>{choice}<CodeBlockCopyButton value={value} /></CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap className="max-h-80 overflow-auto" aria-label={title ?? "Code"}>
        {pretty ? pretty : language && shown.length <= MAX_HIGHLIGHTED_CHARS ? <Highlighted value={shown} language={language} /> : shown}
      </CodeBlockContent>
      {cut && <Button variant="link" size="sm" onClick={() => setAll(true)}>Show all</Button>}
    </CodeBlock>
  );
});

function Highlighted({ value, language }: { value: string; language: string }) {
  return useHighlightedCode(value, language).map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>);
}

const VIEWS = ["Pretty", "JSON"] as const;
/** Data to read, or as the JSON it is. A schema starts as JSON: its names and values are not somebody's data. */
export function Json({ value, title, schema = false }: { value: unknown; title: string; schema?: boolean }) {
  const [view, setView] = useState<(typeof VIEWS)[number]>(schema ? "JSON" : "Pretty");
  // State events bring equal values as new objects, so the text decides whether there is something to draw.
  const text = useMemo(() => typeof value === "string" ? value : json(value), [value]), plain = typeof value === "string";
  const data = useMemo(() => dataOf(plain ? text : JSON.parse(text || "null")), [plain, text]);
  // A text that holds no data has one view, and data that is too long to draw as well.
  const choice = typeof data !== "object" || data === null || text.length > MAX_SHOWN_CHARS ? null : (
    <div role="group" aria-label={`View of ${title}`} className="flex rounded-md bg-muted p-0.5">
      {VIEWS.map(name => <button key={name} type="button" aria-pressed={view === name} onClick={() => setView(name)} className="rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs">{name}</button>)}
    </div>
  );
  const pretty = useMemo(() => <div className="font-sans"><Pretty value={data} /></div>, [data]);
  return <Code value={plain && data !== value ? json(data) : text} language={plain && data === value ? undefined : "json"} title={title} choice={choice} pretty={choice && view === "Pretty" ? pretty : undefined} />;
}
