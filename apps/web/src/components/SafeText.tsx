/**
 * Safe text rendering primitives.
 *
 * All message text, sender names, titles, approval previews and memory digests
 * flow through these components. They emit ONLY React text nodes — no
 * raw HTML-injection APIs anywhere in `apps/web/src/`.
 *
 * Optional URL auto-linking is opt-in and every href is validated by
 * `safeHref` (http/https only; `javascript:` / `data:` are rendered as plain
 * text, never as a link).
 */
import { safeHref } from "../lib/security";

/** Render a string as a pure text node. */
export function PlainText({ text }: { text: string | undefined | null }) {
  return <>{text ?? ""}</>;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"']+/gi;

export interface SafeLinkifiedTextProps {
  text: string;
  /** When false, render plain text only (default true for message bodies). */
  linkify?: boolean;
}

/**
 * Renders text with http(s) URLs turned into safe anchor elements. Everything
 * else stays a React text node. Any candidate URL that fails `safeHref` is
 * rendered verbatim as text.
 */
export function SafeLinkifiedText({ text, linkify = true }: SafeLinkifiedTextProps) {
  if (!linkify) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  URL_RE.lastIndex = 0;
  let key = 0;
  while ((match = URL_RE.exec(text)) !== null) {
    const raw = match[0];
    const start = match.index;
    if (start > lastIndex) parts.push(text.slice(lastIndex, start));
    // Strip trailing punctuation that is not part of the URL.
    let url = raw;
    let trailing = "";
    while (/[.,;:!?)\]]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    const href = safeHref(url);
    if (href) {
      parts.push(
        <a key={`l-${key++}`} href={href} target="_blank" rel="noopener noreferrer nofollow">
          {url}
        </a>,
      );
    } else {
      parts.push(url);
    }
    if (trailing) parts.push(trailing);
    lastIndex = start + raw.length;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return <>{parts}</>;
}
