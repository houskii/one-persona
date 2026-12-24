/**
 * ⌘K Quick Command palette: jumps between spaces, switches channels, and
 * runs a handful of quick actions.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { copy } from "../lib/copy";
import { CloseIcon, CommandIcon } from "./Icons";

export interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

export interface CommandPaletteProps {
  items: CommandItem[];
  onClose: () => void;
}

export function CommandPalette({ items, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) => i.label.toLowerCase().includes(q) || (i.hint ?? "").toLowerCase().includes(q));
  }, [items, query]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  const runItem = (idx: number) => {
    const item = filtered[idx];
    if (!item) return;
    item.run();
    onClose();
  };

  return (
    <div className="wb-modal-backdrop" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="wb-modal cmd"
        role="dialog"
        aria-modal="true"
        aria-label={copy.quickCommandsAria}
        data-testid="command-palette"
        style={{ animation: "none" }}
      >
        <div className="wb-modal-head">
          <h2>
            <CommandIcon /> {copy.quickCommandsTitle}
          </h2>
          <button className="wb-icon-btn" type="button" onClick={onClose} aria-label={copy.commandCloseAria}>
            <CloseIcon />
          </button>
        </div>
        <div className="wb-modal-body">
          <div className="wb-cmd-input-row">
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={copy.commandInputPlaceholder}
              aria-label={copy.commandInputAria}
              data-testid="command-input"
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setActive((a) => Math.min(filtered.length - 1, a + 1));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setActive((a) => Math.max(0, a - 1));
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  runItem(active);
                } else if (e.key === "Escape") {
                  onClose();
                }
              }}
            />
          </div>
          <div className="wb-cmd-list" role="listbox" aria-label={copy.commandListAria}>
            {filtered.length === 0 ? (
              <div className="wb-empty" style={{ padding: "16px 8px" }}>
                {copy.commandEmpty}
              </div>
            ) : (
              filtered.map((item, i) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  className={`wb-cmd-item${i === active ? " active" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => runItem(i)}
                  data-testid={`command-${item.id}`}
                >
                  <span>{item.label}</span>
                  {item.hint ? <small>{item.hint}</small> : null}
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
