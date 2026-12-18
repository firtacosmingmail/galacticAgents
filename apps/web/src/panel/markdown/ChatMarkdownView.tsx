import { memo } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeLink } from './safe-link.js';

/**
 * An agent's line rendered as GitHub Markdown (P8-28, Cosmin 2026-11-20: "a markdown interpreter
 * on the chat windows so the responses are displayed nicely"): headings, emphasis, lists, task
 * lists, code, tables, quotes and links, in the chat's own compact type. The same rules as the
 * deliverables reader (P8-25, decision 126): raw HTML is never rendered, links are kept only for
 * `http`, `https` and `mailto` and open in a new tab with `noopener`, images are never loaded.
 * No syntax highlighting here. Loaded on demand by `ChatMarkdown.tsx`, so the panel's first load
 * does not carry the Markdown parser.
 */
const components: Components = {
  a: ({ href, children }) => {
    const safe = safeLink(href);
    return safe ? (
      <a href={safe} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span className="md-nolink">{children}</span>
    );
  },
  img: ({ alt }) => <span className="md-img">[image{alt ? `: ${alt}` : ''}]</span>,
  // A table or a code block scrolls inside the bubble instead of widening the thread.
  table: ({ children }) => (
    <div className="md-scroll">
      <table>{children}</table>
    </div>
  ),
  pre: ({ children }) => <pre className="md-scroll">{children}</pre>,
};

const urlTransform = (url: string) => safeLink(url) ?? '';
const remarkPlugins = [remarkGfm];

/**
 * Memoised on its text and class (P8-32): parsing is the costliest part of a chat line, and a
 * line that did not change is never parsed again.
 */
const ChatMarkdownView = memo(function ChatMarkdownView({
  text,
  className,
}: {
  text: string;
  className?: string | undefined;
}) {
  return (
    <div className={className ? `chat-md ${className}` : 'chat-md'}>
      <Markdown
        skipHtml
        remarkPlugins={remarkPlugins}
        urlTransform={urlTransform}
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
});

export default ChatMarkdownView;
