/**
 * Security helpers for the web workbench.
 *
 * The workbench NEVER writes raw HTML: all message/title/approval/memory text
 * is rendered as React text nodes (safe by construction). The only place we
 * emit an attribute from data is an `<a href>` — and every href goes through
 * `safeHref`, which allows ONLY `http:` and `https:` URLs and rejects
 * `javascript:`, `data:`, `vbscript:`, `file:` and control-character tricks.
 */

/** Only these URL schemes are ever allowed in rendered links. */
export const SAFE_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Validate a URL against the allowlist. Returns the normalized URL string when
 * the scheme is `http:`/`https:`, otherwise `null` (never render the link).
 */
export function safeHref(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  // Reject control characters / whitespace that browsers may strip inside
  // schemes (e.g. `java\nscript:` or leading `\u0000`).
  // eslint-disable-next-line no-control-regex
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, typeof window !== "undefined" ? window.location.href : "http://localhost/");
  } catch {
    return null;
  }
  if (!SAFE_PROTOCOLS.has(parsed.protocol)) return null;
  return parsed.toString();
}

/** True when a URL is allowed in an `href` attribute. */
export function isSafeHref(raw: string | null | undefined): boolean {
  return safeHref(raw) !== null;
}

/** Escape text for contexts that are unavoidably string-based (e.g. attributes). */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Initial for an avatar glyph (first non-space character, upper-cased). */
export function initialOf(name: string | undefined | null): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "?";
  const ch = Array.from(trimmed)[0] ?? "?";
  return ch.toUpperCase();
}
