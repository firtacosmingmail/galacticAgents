/**
 * The links rendered Markdown keeps (decision 126): `http`, `https` and `mailto` only — a
 * `javascript:` or `data:` link, a relative one (another file) and an anchor become plain text.
 * Shared by the deliverables reader (P8-25) and the chat threads (P8-28).
 */
export function safeLink(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:'
      ? u.href
      : undefined;
  } catch {
    return undefined;
  }
}
