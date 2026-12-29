import { memo, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine, CodeBlockTitle,
} from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { json } from "@/lib/format";

/** Longer text makes the page slow, so it needs a click. */
const MAX_SHOWN_CHARS = 100_000;
const MAX_HIGHLIGHTED_CHARS = 20_000;

export const Code = memo(function Code({ value, language, title }: { value: string; language?: string; title?: string }) {
  const [all, setAll] = useState(false);
  const cut = !all && value.length > MAX_SHOWN_CHARS;
  const shown = cut ? value.slice(0, MAX_SHOWN_CHARS) : value;
  return (
    <CodeBlock size="sm" className="min-w-0 max-w-full bg-card">
      <CodeBlockHeader>
        <CodeBlockTitle>{title ?? language ?? "text"}</CodeBlockTitle>
        <CodeBlockActions><CodeBlockCopyButton value={value} /></CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap className="max-h-80 overflow-auto" aria-label={title ?? "Code"}>
        {language && shown.length <= MAX_HIGHLIGHTED_CHARS ? <Highlighted value={shown} language={language} /> : shown}
      </CodeBlockContent>
      {cut && <Button variant="link" size="sm" onClick={() => setAll(true)}>Show all</Button>}
    </CodeBlock>
  );
});

function Highlighted({ value, language }: { value: string; language: string }) {
  return useHighlightedCode(value, language).map((line, index) => <CodeBlockLine key={index}>{line}</CodeBlockLine>);
}

export function Json({ value, title }: { value: unknown; title: string }) {
  // State events bring equal values as new objects, so the text decides whether there is something to draw.
  const text = useMemo(() => typeof value === "string" ? value : json(value), [value]);
  return <Code value={text} language={typeof value === "string" ? undefined : "json"} title={title} />;
}
