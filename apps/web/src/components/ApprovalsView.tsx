/**
 * Approvals & Autopilot view: dedicated approval queue.
 *
 * Lists approvals from `GET /api/v1/approvals` (pending first, then history),
 * and opens the shared `ApprovalModal` for inspection/approval. State updates
 * live via the multiplexed `/api/v1/stream` (parent bumps `refreshTick`).
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, relativeTime } from "../lib/copy";
import type { ApprovalRecord } from "../api/types";
import { ApprovalModal, riskBadgeClass } from "./ApprovalModal";
import { ApproveIcon, RefreshIcon } from "./Icons";
import { AmaMrPanel } from "./AmaMrPanel";

export interface ApprovalsViewProps {
  onToast: (message: string) => void;
  refreshTick: number;
  /** Optional externally-opened approval (e.g. from the composer flow). */
  externalApproval: ApprovalRecord | null;
  onClearExternalApproval: () => void;
}

const STATE_ORDER = ["pending_approval", "proposed", "executing", "awaiting_receipt"];

export function ApprovalsView({ onToast, refreshTick, externalApproval, onClearExternalApproval }: ApprovalsViewProps) {
  const [items, setItems] = useState<ApprovalRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.approvals();
      setItems(res.items ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.approvalsLoadFailed);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const sorted = useMemo(() => {
    const rank = (s: string) => {
      const i = STATE_ORDER.indexOf(s);
      return i === -1 ? STATE_ORDER.length : i;
    };
    return items
      .slice()
      .sort((a, b) => rank(a.state) - rank(b.state) || b.updated_at_ms - a.updated_at_ms);
  }, [items]);

  const pendingCount = sorted.filter((a) => a.state === "pending_approval" || a.state === "proposed").length;

  // The modal shows either the externally opened approval (from the send
  // proposal flow) or the queue item selected here. Prefer the freshest queue
  // record for the same id so SSE updates are reflected.
  const modalId = externalApproval?.id ?? openId;
  const modalApproval = useMemo(() => {
    if (!modalId) return null;
    const fromList = sorted.find((a) => a.id === modalId);
    if (fromList) return fromList;
    return externalApproval && externalApproval.id === modalId ? externalApproval : null;
  }, [modalId, sorted, externalApproval]);

  const closeModal = () => {
    setOpenId(null);
    if (externalApproval) onClearExternalApproval();
  };

  const onResolved = (id: string, outcome: "approved" | "rejected") => {
    onToast(outcome === "approved" ? copy.approvalsApprovedToast : copy.approvalsRejectedToast);
    if (externalApproval?.id === id) onClearExternalApproval();
    void load();
  };

  return (
    <div className="wb-view-scroll" data-testid="approvals-view">
      <div className="wb-view-head">
        <div>
          <h1>{copy.approvalsTitle}</h1>
          <div className="sub">
            {loading ? copy.approvalsRefreshing : `${pendingCount} ${copy.approvalsSubtitlePending} · ${copy.approvalsSubtitleTotal} ${sorted.length}`}
          </div>
        </div>
        <div className="wb-graph-toolbar">
          <button type="button" className="wb-btn sm" onClick={() => void load()} disabled={loading}>
            <RefreshIcon size={13} /> {copy.approvalsRefresh}
          </button>
        </div>
      </div>

      {error ? (
        <div className="wb-login-error" role="alert">
          {error}
        </div>
      ) : null}

      {!loading && sorted.length === 0 ? (
        <div className="wb-island" style={{ padding: 40 }}>
          <div className="wb-empty">
            {copy.approvalsEmpty}
          </div>
        </div>
      ) : (
        <div className="wb-approval-list" data-testid="approval-list">
          {sorted.map((a) => (
            <button
              key={a.id}
              type="button"
              className="wb-approval-card"
              onClick={() => setOpenId(a.id)}
              data-testid={`approval-card-${a.id}`}
              data-state={a.state}
            >
              <div className="wb-approval-card-top">
                <span className={riskBadgeClass(a.risk_level)}>{a.risk_level}</span>
                <span className="wb-tag">{a.transport}</span>
                <span className={`wb-tag ${a.state === "pending_approval" ? "warn" : a.state === "verified" ? "ok" : "muted"}`}>
                  {a.state}
                </span>
                <span className="wb-tag signal" style={{ marginLeft: "auto" }}>
                  {a.action}
                </span>
              </div>
              <h3>{a.preview?.target?.title ?? a.preview?.target?.conversation_urn ?? a.source_id}</h3>
              <div className="wb-approval-summary">{a.preview?.summary ?? `${a.action} · ${a.source_id}`}</div>
              <div className="wb-approval-foot">
                <span>
                  {a.source_id} · {relativeTime(a.updated_at_ms)}
                </span>
                <span className="wb-btn sm">
                  <ApproveIcon size={12} /> {copy.approvalsReview}
                </span>
              </div>
            </button>
          ))}
        </div>
      )}

      {modalApproval ? (
        <ApprovalModal approval={modalApproval} onClose={closeModal} onResolved={onResolved} />
      ) : null}

      <AmaMrPanel refreshTick={refreshTick} onToast={onToast} />
    </div>
  );
}
