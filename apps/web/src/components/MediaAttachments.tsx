/**
 * `Message.attachments[]` renderer for message bubbles.
 *
 *  - Image / sticker attachments render lazy-loaded inline thumbnails pointing
 *    at the L2 safe-media proxy:
 *      `/api/v1/media?media_urn=${encodeURIComponent(urn)}&source_id=${encodeURIComponent(sourceId)}`
 *    Clicking opens a lightweight expand-preview modal; a broken image falls
 *    back gracefully to a labelled placeholder.
 *  - Non-image attachments render clean file chips: kind badge, filename and
 *    formatted byte size.
 *
 * SECURITY: only `<img src>` is used for fetchable image attachments, and the
 * URL is always built from the validated media URN; no raw HTML is emitted.
 * Attachments marked `fetchable: false` are never fetched (rendered as plain
 * metadata chips).
 */
import { useEffect, useState } from "react";
import type { AttachmentRef } from "../api/types";
import { copy } from "../lib/copy";

const IMAGE_KINDS = new Set(["image", "sticker"]);
const SAFE_MEDIA_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface MediaAttachmentsProps {
  attachments: AttachmentRef[];
  sourceId: string;
}

/** Build the L2 media proxy URL for a fetchable attachment URN. */
export function mediaUrl(urn: string, sourceId: string): string {
  return `/api/v1/media?media_urn=${encodeURIComponent(urn)}&source_id=${encodeURIComponent(sourceId)}`;
}

/** True when the attachment can be rendered as an inline image. */
export function isImageAttachment(a: AttachmentRef): boolean {
  if (!IMAGE_KINDS.has(a.kind)) return false;
  if (!a.fetchable) return false;
  const urn = a.urn;
  if (!urn) return false;
  if (a.mime_type && !SAFE_MEDIA_MIMES.has(a.mime_type.toLowerCase())) return false;
  return true;
}

/** Human-readable byte size (`1.4 KB`, `2.0 MB`, `512 B`). */
export function formatBytes(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

function kindBadge(kind: string): string {
  const labels: Record<string, string> = {
    file: copy.mediaKindFile,
    audio: copy.mediaKindAudio,
    video: copy.mediaKindVideo,
    image: copy.mediaKindImage,
    sticker: copy.mediaKindSticker,
    other: copy.mediaKindOther,
  };
  return labels[kind] ?? kind.toUpperCase();
}

function ImageThumb({ attachment, sourceId, onExpand }: { attachment: AttachmentRef; sourceId: string; onExpand: (a: AttachmentRef) => void }) {
  const [broken, setBroken] = useState(false);
  const url = mediaUrl(attachment.urn!, sourceId);
  if (broken) {
    return (
      <span className="wb-attachment-image-fallback" data-testid="attachment-image-fallback">
        🖼 {attachment.name ?? copy.mediaImageUnavailable}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="wb-attachment-image"
      data-testid="attachment-image"
      aria-label={attachment.name ?? copy.mediaImageAttachment}
      onClick={() => onExpand(attachment)}
    >
      <img
        src={url}
        alt={attachment.name ?? copy.mediaImageAttachment}
        loading="lazy"
        onError={() => setBroken(true)}
        width={attachment.width ? Math.min(attachment.width, 240) : undefined}
        height={attachment.height ? Math.min(attachment.height, 180) : undefined}
      />
    </button>
  );
}

export function MediaAttachments({ attachments, sourceId }: MediaAttachmentsProps) {
  const [expanded, setExpanded] = useState<AttachmentRef | null>(null);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setExpanded(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  if (!attachments || attachments.length === 0) return null;
  const images = attachments.filter((a) => isImageAttachment(a));
  const files = attachments.filter((a) => !isImageAttachment(a));

  return (
    <div className="wb-bubble-attachments" data-testid="message-attachments">
      {images.length > 0 ? (
        <div className="wb-attachment-images" data-testid="attachment-images">
          {images.map((a) => (
            <ImageThumb key={a.id} attachment={a} sourceId={sourceId} onExpand={setExpanded} />
          ))}
        </div>
      ) : null}
      {files.length > 0 ? (
        <div className="wb-attachment-files" data-testid="attachment-files">
          {files.map((a) => (
            <span className="wb-attachment-chip" data-testid="attachment-file" key={a.id}>
              <span className="wb-attachment-kind" data-kind={a.kind}>
                {kindBadge(a.kind)}
              </span>
              <span className="wb-attachment-name">{a.name ?? a.id}</span>
              {formatBytes(a.size_bytes) ? <span className="wb-attachment-size">{formatBytes(a.size_bytes)}</span> : null}
            </span>
          ))}
        </div>
      ) : null}
      {expanded ? (
        <div
          className="wb-image-modal"
          role="dialog"
          aria-modal="true"
          aria-label={expanded.name ?? copy.mediaImagePreview}
          data-testid="image-preview-modal"
          onClick={() => setExpanded(null)}
        >
          <div className="wb-image-modal-body" onClick={(e) => e.stopPropagation()}>
            <img src={mediaUrl(expanded.urn!, sourceId)} alt={expanded.name ?? copy.mediaImagePreview} data-testid="image-preview-full" />
            <button type="button" className="wb-image-modal-close" onClick={() => setExpanded(null)} aria-label={copy.mediaClosePreview}>
              ✕
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
