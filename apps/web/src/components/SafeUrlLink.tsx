/**
 * A single link rendered from an untrusted URL string. Uses `safeHref` to
 * allow only http/https; disallowed schemes (`javascript:`, `data:`, ...)
 * render as inert plain text.
 */
import { copy } from "../lib/copy";
import { safeHref } from "../lib/security";
import { SafeLinkifiedText } from "./SafeText";

export function SafeLink({ href, children }: { href: string | undefined | null; children?: React.ReactNode }) {
  const safe = safeHref(href);
  const label = children ?? href ?? "";
  if (!safe) return <span data-blocked-href="true">{label}</span>;
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer nofollow">
      {children ?? safe}
    </a>
  );
}

/** Explicitly blocked-link helper used to render a raw URL safely. */
export function UntrustedUrlText({ url }: { url: string }) {
  const safe = safeHref(url);
  if (!safe) {
    return (
      <span className="wb-blocked-link" title={copy.mediaBlockedLink}>
        {url}
      </span>
    );
  }
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer nofollow">
      {url}
    </a>
  );
}

export { SafeLinkifiedText };
