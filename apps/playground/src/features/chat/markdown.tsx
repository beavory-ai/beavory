import { isValidElement, memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Code } from "@/features/chat/code";

const REMOTE = /^https?:/i;
const LANGUAGE = /language-(\S+)/;

const components: Components = {
  a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>,
  // Loading it would tell its server that this chat was read, and an answer could carry data out in the address.
  img: ({ src, alt }) => typeof src === "string" && REMOTE.test(src)
    ? <a href={src} target="_blank" rel="noreferrer noopener">{alt || src}</a>
    : <span>{alt}</span>,
  table: ({ children }) => <div className="typeset-scroll"><table>{children}</table></div>,
  pre: ({ children }) => {
    const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children.props : { children };
    return <Code value={String(code.children ?? "").replace(/\n$/, "")} language={LANGUAGE.exec(code.className ?? "")?.[1]} />;
  },
};

/** Text of a model: Markdown without raw HTML. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="typeset typeset-chat min-w-0 wrap-anywhere">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
    </div>
  );
});
