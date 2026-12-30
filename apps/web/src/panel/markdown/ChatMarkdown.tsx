import { lazy, memo, Suspense } from 'react';

/** The Markdown renderer, loaded the first time a chat shows an agent's line (P8-28). */
const ChatMarkdownView = lazy(() => import('./ChatMarkdownView.js'));

/**
 * An agent's line as Markdown (P8-28). The parser (react-markdown, remark-gfm) is loaded on
 * demand, like the deliverables reader (P8-25), so the panel's first load does not carry it; until
 * it arrives the line shows as plain text, as before.
 */
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const cls = className ? `${className} chat-md-plain` : 'chat-md-plain';
  return (
    <Suspense fallback={<div className={cls}>{text}</div>}>
      <ChatMarkdownView text={text} className={className} />
    </Suspense>
  );
});
