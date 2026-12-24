/**
 * Structured interactive message card renderer (`ext.<source>.card`).
 *
 * Renders the bounded `card_view()` description produced by the read driver:
 * header/title/subtitle, text runs (`bold`, `code`, `tag`, `at`, `link`),
 * tables, columns, panels, code blocks, and link buttons.
 *
 * SECURITY: this component emits ONLY React text nodes and validated anchors.
 * There is ZERO raw-HTML injection: React text nodes only, never inner-HTML sinks.
 * Every `href` goes through `safeHref`, which allows only `http:` / `https:`
 * and rejects `javascript:`, `data:`, `vbscript:`, `file:` and control-char
 * tricks — a blocked link renders as inert plain text.
 */
import { safeHref } from "../lib/security";
import type {
  CardActionsBlock,
  CardBlock,
  CardCodeBlock,
  CardColumnsBlock,
  CardPanelBlock,
  CardRun,
  CardTableBlock,
  CardTextBlock,
  InteractiveCardView,
} from "../api/types";

export interface InteractiveCardProps {
  card: InteractiveCardView;
}

const SAFE_TEMPLATE = new Set(["blue", "wathet", "turquoise", "green", "lime", "yellow", "orange", "red", "carmine", "violet", "purple", "indigo", "grey", "neutral"]);

function runStyleClass(style: string | undefined): string {
  switch (style) {
    case "bold":
    case "code":
    case "tag":
    case "at":
    case "link":
    case "heading":
    case "muted":
      return `wb-card-run ${style}`;
    default:
      return "wb-card-run";
  }
}

function CardRunSpan({ run }: { run: CardRun }) {
  const text = run.text;
  if (run.style === "link" || run.url) {
    const href = safeHref(run.url);
    if (href) {
      return (
        <a className="wb-card-run link" href={href} target="_blank" rel="noopener noreferrer nofollow">
          {text}
        </a>
      );
    }
    // Blocked / missing URL: render inert text (never an anchor).
    return <span className="wb-card-run" data-blocked-href="true">{text}</span>;
  }
  if (run.style === "code") {
    return <code className={runStyleClass(run.style)}>{text}</code>;
  }
  return <span className={runStyleClass(run.style)}>{text}</span>;
}

function CardRuns({ runs }: { runs: CardRun[] }) {
  return (
    <>
      {runs.map((run, i) => (
        <CardRunSpan key={i} run={run} />
      ))}
    </>
  );
}

function TextBlockView({ block }: { block: CardTextBlock }) {
  return (
    <div className={`wb-card-block wb-card-text${block.note ? " note" : ""}`}>
      <CardRuns runs={block.runs} />
    </div>
  );
}

function TableBlockView({ block }: { block: CardTableBlock }) {
  const header = block.header ?? [];
  const rows = block.rows ?? [];
  return (
    <div className="wb-card-block wb-card-table-wrap">
      <table className="wb-card-table">
        <thead>
          <tr>
            {header.map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {row.map((cell, ci) => (
                <td key={ci}>
                  <CardRuns runs={cell} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ColumnsBlockView({ block }: { block: CardColumnsBlock }) {
  return (
    <div className="wb-card-block wb-card-columns">
      {(block.columns ?? []).map((col, i) => (
        <div className="wb-card-column" key={i}>
          {col.map((child, j) => (
            <CardBlockView key={j} block={child} />
          ))}
        </div>
      ))}
    </div>
  );
}

function ActionsBlockView({ block }: { block: CardActionsBlock }) {
  const buttons = block.buttons ?? [];
  return (
    <div className="wb-card-block wb-card-actions">
      {buttons.map((button, i) => {
        const href = safeHref(button.url);
        if (href) {
          return (
            <a
              key={i}
              className="wb-card-button"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="card-button"
            >
              {button.text || button.url}
            </a>
          );
        }
        return (
          <span key={i} className="wb-card-button inert" data-blocked-href="true" data-testid="card-button-blocked">
            {button.text || button.url}
          </span>
        );
      })}
    </div>
  );
}

function PanelBlockView({ block }: { block: CardPanelBlock }) {
  return (
    <details className="wb-card-block wb-card-panel" open>
      <summary>
        <CardRuns runs={block.title ?? []} />
      </summary>
      {(block.blocks ?? []).map((child, i) => (
        <CardBlockView key={i} block={child} />
      ))}
    </details>
  );
}

function CodeBlockView({ block }: { block: CardCodeBlock }) {
  return (
    <div className="wb-card-block wb-card-code">
      {block.language ? <span className="wb-card-code-lang">{block.language}</span> : null}
      <pre>
        <code>{block.text}</code>
      </pre>
    </div>
  );
}

function CardBlockView({ block }: { block: CardBlock }) {
  if (!block || typeof block !== "object") return null;
  switch (block.type) {
    case "text":
      return <TextBlockView block={block} />;
    case "table":
      return <TableBlockView block={block} />;
    case "columns":
      return <ColumnsBlockView block={block} />;
    case "actions":
      return <ActionsBlockView block={block} />;
    case "panel":
      return <PanelBlockView block={block} />;
    case "code":
      return <CodeBlockView block={block} />;
    case "hr":
      return <hr className="wb-card-hr" />;
    case "placeholder":
      return <div className="wb-card-block wb-card-placeholder">{block.text}</div>;
    default:
      return null;
  }
}

export function InteractiveCard({ card }: InteractiveCardProps) {
  if (!card || typeof card !== "object") return null;
  const template = card.template && SAFE_TEMPLATE.has(card.template) ? card.template : null;
  const blocks = card.blocks ?? [];
  const tags = card.tags ?? [];
  return (
    <div className="wb-interactive-card" data-testid="interactive-card" data-template={template ?? undefined}>
      {card.title || card.subtitle ? (
        <div className="wb-card-header">
          {card.title ? <div className="wb-card-title">{card.title}</div> : null}
          {card.subtitle ? <div className="wb-card-subtitle">{card.subtitle}</div> : null}
        </div>
      ) : null}
      {tags.length > 0 ? (
        <div className="wb-card-tags">
          {tags.map((tag, i) => (
            <span key={i} className={`wb-tag ${tag.color ?? ""}`} data-color={tag.color}>
              {tag.text}
            </span>
          ))}
        </div>
      ) : null}
      {blocks.length > 0 ? (
        <div className="wb-card-blocks">
          {blocks.map((block, i) => (
            <CardBlockView key={i} block={block} />
          ))}
        </div>
      ) : card.summary ? (
        <div className="wb-card-block wb-card-text">{card.summary}</div>
      ) : null}
    </div>
  );
}

/** Extract a structured card view from a message's `ext` bag, if any. */
export function cardFromExt(ext: Record<string, Record<string, unknown>> | undefined): InteractiveCardView | null {
  if (!ext || typeof ext !== "object") return null;
  for (const ns of Object.values(ext)) {
    if (ns && typeof ns === "object" && (ns as Record<string, unknown>).card) {
      const card = (ns as Record<string, unknown>).card;
      if (card && typeof card === "object" && !Array.isArray(card)) {
        return card as InteractiveCardView;
      }
    }
  }
  return null;
}
