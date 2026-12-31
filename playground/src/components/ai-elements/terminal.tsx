/* From AI Elements (Copyright 2023 Vercel, Inc., Apache-2.0), https://elements.ai-sdk.dev. Changed: shows the command and its exit code, plain text instead of ansi-to-react. */
import { useEffect, useRef } from "react"
import { TerminalIcon } from "lucide-react"

export function Terminal({ command, output, exitCode, isStreaming = false }: { command: string; output: string; exitCode: number | null; isStreaming?: boolean }) {
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => { content.current!.scrollTop = content.current!.scrollHeight }, [output])
  return (
    <div className="min-w-0 overflow-hidden rounded-md border border-zinc-800 bg-zinc-950 text-zinc-100">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-1.5 text-xs text-zinc-400">
        <TerminalIcon className="size-3.5" />Terminal
        {exitCode !== null && <span className={exitCode === 0 ? "ml-auto" : "ml-auto text-red-400"}>exit {exitCode}</span>}
      </div>
      {/* Focusable, so the keyboard can scroll it. */}
      <div ref={content} tabIndex={0} role="region" aria-label="Terminal output" className="max-h-72 overflow-auto p-3 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-inset">
        <pre className="whitespace-pre-wrap wrap-anywhere">
          <span className="text-zinc-400">$ </span>{command}{"\n"}{output}
          {isStreaming && <span className="inline-block h-3.5 w-1.5 animate-pulse bg-zinc-100 align-middle motion-reduce:animate-none" />}
        </pre>
      </div>
    </div>
  )
}
