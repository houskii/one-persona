/**
 * Phase 6A L1 web workbench tests:
 *  - `Message.attachments[]` renders inline lazy image thumbnails (URL built
 *    from the media URN) with a click-to-expand preview modal and a graceful
 *    broken-image fallback, plus clean file chips (kind badge, filename, size).
 *  - Structured interactive cards (`ext.<source>.card`) render header/tags,
 *    styled runs (`bold`, `code`, `tag`, `at`, `link`), tables and link
 *    buttons (target=_blank rel=noopener noreferrer).
 *  - ZERO raw-HTML injection, and `javascript:` / `data:` URLs in cards (text
 *    runs and buttons) are blocked (rendered inert, never as anchors).
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { MediaAttachments, formatBytes, isImageAttachment, mediaUrl } from "../src/components/MediaAttachments";
import { InteractiveCard, cardFromExt } from "../src/components/InteractiveCard";
import type { AttachmentRef, InteractiveCardView } from "../src/api/types";

afterEach(() => {
  cleanup();
});

const SOURCE = "demo";

function attachment(overrides: Partial<AttachmentRef>): AttachmentRef {
  return {
    id: "ImgKey12345",
    kind: "image",
    urn: "op://demo/media/images/ImgKey12345",
    fetchable: true,
    ...overrides,
  };
}

describe("MediaAttachments helpers", () => {
  it("builds the media proxy URL with encoded URN and source_id", () => {
    expect(mediaUrl("op://demo/media/images/ImgKey12345", "demo")).toBe(
      "/api/v1/media?media_urn=op%3A%2F%2Fdemo%2Fmedia%2Fimages%2FImgKey12345&source_id=demo",
    );
  });

  it("classifies image attachments (kind + fetchable + safe mime) and formats byte sizes", () => {
    expect(isImageAttachment(attachment({}))).toBe(true);
    expect(isImageAttachment(attachment({ kind: "sticker" }))).toBe(true);
    expect(isImageAttachment(attachment({ kind: "file" }))).toBe(false);
    expect(isImageAttachment(attachment({ fetchable: false }))).toBe(false);
    expect(isImageAttachment(attachment({ mime_type: "image/svg+xml" }))).toBe(false);
    expect(isImageAttachment(attachment({ urn: undefined }))).toBe(false);
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(undefined)).toBe("");
  });
});

describe("MediaAttachments rendering", () => {
  it("renders lazy inline image thumbnails pointing at /api/v1/media", () => {
    const items = [
      attachment({ id: "ImgKey12345", name: "photo.png" }),
      attachment({ id: "StickerKey9", kind: "sticker", urn: "op://demo/media/stickers/StickerKey9", name: "sticker" }),
    ];
    render(<MediaAttachments attachments={items} sourceId={SOURCE} />);
    const thumbs = screen.getAllByTestId("attachment-image");
    expect(thumbs.length).toBe(2);
    const imgs = screen.getAllByRole("img");
    expect(imgs.length).toBe(2);
    for (const img of imgs) {
      expect(img.getAttribute("loading")).toBe("lazy");
      expect(img.getAttribute("src")).toContain("/api/v1/media?media_urn=");
      expect(img.getAttribute("src")).toContain("&source_id=demo");
    }
    expect(imgs[0]!.getAttribute("src")).toBe(
      `/api/v1/media?media_urn=${encodeURIComponent("op://demo/media/images/ImgKey12345")}&source_id=demo`,
    );
  });

  it("opens a click-to-expand preview modal and closes on Escape", () => {
    render(<MediaAttachments attachments={[attachment({ name: "photo.png" })]} sourceId={SOURCE} />);
    expect(screen.queryByTestId("image-preview-modal")).toBeNull();
    fireEvent.click(screen.getByTestId("attachment-image"));
    expect(screen.getByTestId("image-preview-modal")).toBeTruthy();
    expect(screen.getByTestId("image-preview-full").getAttribute("src")).toContain("/api/v1/media?media_urn=");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("image-preview-modal")).toBeNull();
  });

  it("falls back gracefully when the image fails to load", () => {
    render(<MediaAttachments attachments={[attachment({ name: "broken.png" })]} sourceId={SOURCE} />);
    const img = screen.getByRole("img");
    fireEvent.error(img);
    expect(screen.getByTestId("attachment-image-fallback")).toBeTruthy();
    expect(screen.queryByTestId("attachment-image")).toBeNull();
  });

  it("renders non-image attachments as clean file chips (kind badge, filename, size)", () => {
    const files = [
      attachment({ id: "f1", kind: "file", name: "report.pdf", size_bytes: 2048, urn: undefined, fetchable: false }),
      attachment({ id: "f2", kind: "audio", name: "voice.m4a", size_bytes: 512, urn: undefined, fetchable: false }),
    ];
    render(<MediaAttachments attachments={files} sourceId={SOURCE} />);
    const chips = screen.getAllByTestId("attachment-file");
    expect(chips.length).toBe(2);
    expect(chips[0]!.textContent).toContain("FILE");
    expect(chips[0]!.textContent).toContain("report.pdf");
    expect(chips[0]!.textContent).toContain("2.0 KB");
    expect(chips[1]!.textContent).toContain("AUDIO");
    expect(chips[1]!.textContent).toContain("voice.m4a");
  });
});

function mkCard(overrides: Partial<InteractiveCardView> = {}): InteractiveCardView {
  return {
    label: "卡片",
    title: "Release notice",
    subtitle: "v1.2",
    template: "blue",
    tags: [{ text: "New", color: "green" }],
    summary: "",
    blocks: [
      {
        type: "text",
        runs: [
          { text: "Hello " },
          { text: "world", style: "bold" },
          { text: "run" },
          { text: "smile", style: "tag" },
          { text: "@Alice", style: "at" },
          { text: "Docs", style: "link", url: "https://example.com/docs" },
        ],
      },
    ],
    ...overrides,
  };
}

describe("InteractiveCard rendering", () => {
  it("renders header, tags, styled runs, tables and link buttons safely", () => {
    const card: InteractiveCardView = mkCard({
      blocks: [
        {
          type: "text",
          runs: [
            { text: "Hello " },
            { text: "world", style: "bold" },
            { text: "smile", style: "tag" },
            { text: "@Alice", style: "at" },
            { text: "Docs", style: "link", url: "https://example.com/docs" },
            { text: "code()", style: "code" },
          ],
        },
        {
          type: "table",
          header: ["Name", "Score"],
          rows: [
            [[{ text: "Alice", style: "bold" }], [{ text: "10" }]],
            [[{ text: "Bob" }], [{ text: "20" }]],
          ],
        },
        {
          type: "actions",
          buttons: [{ text: "Open", url: "https://example.com/open" }],
        },
      ],
    });
    const { container } = render(<InteractiveCard card={card} />);
    const root = screen.getByTestId("interactive-card");
    expect(root.getAttribute("data-template")).toBe("blue");
    expect(container.textContent).toContain("Release notice");
    expect(container.textContent).toContain("v1.2");
    expect(container.textContent).toContain("New");
    // Styled runs.
    expect(container.querySelector(".wb-card-run.bold")?.textContent).toBe("world");
    expect(container.querySelector(".wb-card-run.tag")?.textContent).toBe("smile");
    expect(container.querySelector(".wb-card-run.at")?.textContent).toBe("@Alice");
    expect(container.querySelector(".wb-card-run.code")?.textContent).toBe("code()");
    const link = container.querySelector("a.wb-card-run.link") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://example.com/docs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    // Table.
    expect(container.querySelector("table.wb-card-table th")?.textContent).toBe("Name");
    const rows = container.querySelectorAll("tbody tr");
    expect(rows.length).toBe(2);
    expect(rows[0]!.querySelector("td")?.textContent).toBe("Alice");
    // Link button.
    const button = screen.getByTestId("card-button") as HTMLAnchorElement;
    expect(button.getAttribute("href")).toBe("https://example.com/open");
    expect(button.getAttribute("target")).toBe("_blank");
    expect(button.getAttribute("rel")).toBe("noopener noreferrer");
    expect(button.textContent).toBe("Open");
  });

  it("blocks javascript: and data: URLs in text runs and buttons (no anchors rendered)", () => {
    const card: InteractiveCardView = mkCard({
      blocks: [
        {
          type: "text",
          runs: [
            { text: "EvilJS", style: "link", url: "javascript:alert(1)" },
            { text: "EvilData", style: "link", url: "data:text/html,<script>alert(1)</script>" },
          ],
        },
        {
          type: "actions",
          buttons: [
            { text: "JSButton", url: "javascript:alert(1)" },
            { text: "DataButton", url: "data:text/html,<script>alert(1)</script>" },
            { text: "GoodButton", url: "https://example.com/ok" },
          ],
        },
      ],
    });
    const { container } = render(<InteractiveCard card={card} />);
    // No anchor may carry a javascript:/data: href.
    for (const a of Array.from(container.querySelectorAll("a"))) {
      const href = a.getAttribute("href") ?? "";
      expect(href.startsWith("javascript:")).toBe(false);
      expect(href.startsWith("data:")).toBe(false);
    }
    const blockedRuns = container.querySelectorAll('[data-blocked-href="true"]');
    expect(blockedRuns.length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain("EvilJS");
    expect(container.textContent).toContain("JSButton");
    // Exactly one real button anchor (the safe https link).
    const anchors = container.querySelectorAll("a");
    expect(anchors.length).toBe(1);
    expect(anchors[0]!.getAttribute("href")).toBe("https://example.com/ok");
    expect(screen.getAllByTestId("card-button-blocked").length).toBe(2);
  });

  it("never injects raw HTML from untrusted card text", () => {
    const card: InteractiveCardView = mkCard({
      title: "<script>window.__pwned = true</script>",
      blocks: [
        {
          type: "text",
          runs: [{ text: "<img src=x onerror=alert(1)>" }, { text: "Note", style: "link", url: "https://example.com/x" }],
        },
      ],
    });
    const { container } = render(<InteractiveCard card={card} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
    expect(container.textContent).toContain("<script>window.__pwned = true</script>");
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("extracts a card from any ext namespace via cardFromExt", () => {
    expect(cardFromExt(undefined)).toBeNull();
    expect(cardFromExt({ demo: { msg_type: "card" } })).toBeNull();
    const card = mkCard();
    expect(cardFromExt({ demo: { card } })).toEqual(card);
    expect(cardFromExt({ wechat: { card }, demo: {} })).toEqual(card);
  });
});
