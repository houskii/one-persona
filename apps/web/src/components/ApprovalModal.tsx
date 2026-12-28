/**
 * Approval Confirmation Modal.
 *
 * Shows the full L4 preview for a pending-approval action: target, message
 * preview, risk level, transport, warnings, idempotency key and the history
 * timeline. Anti-misclick guard: for `high` risk or `gui` transport approvals
 * the user MUST tick an explicit confirmation checkbox before the
 * "Approve & Execute" button becomes enabled.
 */
import { useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, fullTime } from "../lib/copy";
import type { ApprovalRecord } from "../api/types";
import { ApproveIcon, CloseIcon, ShieldIcon } from "./Icons";

export type ApprovalOutcome = "approved" | "rejected" | "pendingReceipt" | "failed";

export interface ApprovalModalProps {
  approval: ApprovalRecord;
  onClose: () => void;
  onResolved?: (id: string, outcome: ApprovalOutcome) => void;
}

const RISK_LABEL: Record<string, string> = {
  low: copy.approvalRiskLow,
  medium: copy.approvalRiskMedium,
  high: copy.approvalRiskHigh,
};

export function riskBadgeClass(risk: string): string {
  if (risk === "high") return "wb-risk high";
  if (risk === "medium") return "wb-risk medium";
  return "wb-risk low";
}

/** True when the approval needs the extra explicit confirmation checkbox. */
export function needsAntiMisclickGuard(a: Pick<ApprovalRecord, "risk_level" | "transport">): boolean {
  return a.risk_level === "high" || a.transport === "gui";
}

function targetTitle(a: ApprovalRecord): string {
  return a.preview?.target?.title ?? a.preview?.target?.conversation_urn ?? copy.approvalUnknownTarget;
}

function messageText(a: ApprovalRecord): string | undefined {
  const t = a.args?.text ?? a.args?.message ?? a.args?.content;
  return typeof t === "string" ? t : undefined;
}

export function ApprovalModal({ approval, onClose, onResolved }: ApprovalModalProps) {
  const guarded = needsAntiMisclickGuard(approval);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<ApprovalRecord>(approval);

  // Sync when a fresh copy of the same approval arrives (e.g. via SSE).
  useEffect(() => {
    setLive(approval);
    setConfirmed(false);
    setError(null);
  }, [approval.id, approval.updated_at_ms]);

  // Reset the checkbox whenever the guarded pair changes.
  useEffect(() => {
    setConfirmed(false);
  }, [approval.id, approval.risk_level, approval.transport]);

  const pending = live.state === "pending_approval" || live.state === "proposed";
  const canApprove = useMemo(() => {
    if (!pending || busy) return false;
    if (guarded && !confirmed) return false;
    return true;
  }, [busy, guarded, confirmed, pending]);

  const approve = async () => {
    if (!canApprove) return;
    setBusy("approve");
    setError(null);
    try {
      const result = await api.approve(live.id);
      const outcome = result.outcome !== "accepted" ? "failed"
        : result.state === "verified" ? "approved" : "pendingReceipt";
      onResolved?.(live.id, outcome);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.approvalFailed);
    } finally {
      setBusy(null);
    }
  };

  const reject = async () => {
    if (!pending || busy) return;
    setBusy("reject");
    setError(null);
    try {
      await api.reject(live.id);
      onResolved?.(live.id, "rejected");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.approvalRejectFailed);
    } finally {
      setBusy(null);
    }
  };

  const previewText = messageText(live);
  const summary = live.preview?.summary ?? `${live.action} → ${targetTitle(live)}`;

  return (
    <div className="wb-modal-backdrop" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="wb-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="approval-modal-title"
        data-testid="approval-modal"
      >
        <div className="wb-modal-head">
          <h2 id="approval-modal-title">
            <ShieldIcon /> {copy.approvalRequired}
          </h2>
          <button className="wb-icon-btn" type="button" onClick={onClose} aria-label={copy.approvalCloseAria}>
            <CloseIcon />
          </button>
        </div>
        <div className="wb-modal-body">
          {error ? (
            <div className="wb-login-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="wb-approval-card-top">
            <span className={riskBadgeClass(live.risk_level)} data-testid="approval-risk">
              {RISK_LABEL[live.risk_level] ?? live.risk_level}
            </span>
            <span className="wb-tag">{copy.approvalTransportLabel}：{live.transport}</span>
            <span className="wb-tag signal">{copy.approvalStateLabel}：{live.state}</span>
            <span className="wb-tag muted">{copy.approvalSourceLabel}：{live.source_id}</span>
          </div>

          <div className="wb-preview-block" data-testid="approval-summary">
            {summary}
          </div>

          <div className="wb-card" style={{ padding: "10px 12px" }}>
            <div className="wb-kv">
              <span>{copy.approvalTarget}</span>
              <b>{targetTitle(live)}</b>
            </div>
            <div className="wb-kv">
              <span>{copy.approvalAction}</span>
              <b>{live.action}</b>
            </div>
            <div className="wb-kv">
              <span>{copy.approvalIdempotencyKey}</span>
              <b>{live.idempotency_key}</b>
            </div>
            <div className="wb-kv">
              <span>{copy.approvalRequestedBy}</span>
              <b>{live.requested_by}</b>
            </div>
          </div>

          {previewText ? (
            <div>
              <div className="wb-card-title" style={{ marginBottom: 4 }}>
                {copy.approvalMessagePreview}
              </div>
              <div className="wb-preview-block" data-testid="approval-message-preview">
                {previewText}
              </div>
            </div>
          ) : null}

          {(live.preview?.warnings ?? []).length > 0 ? (
            <ul className="wb-warning-list" data-testid="approval-warnings">
              {(live.preview?.warnings ?? []).map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          ) : null}

          {guarded ? (
            <label className="wb-guard">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                data-testid="approval-confirm-checkbox"
              />
              <span>
                {live.transport === "gui" ? copy.approvalGuardGui : copy.approvalGuardHigh}{" "}
                {copy.approvalGuardReviewed}
              </span>
            </label>
          ) : null}

          {(live.history ?? []).length > 0 ? (
            <div>
              <div className="wb-card-title" style={{ marginBottom: 4 }}>
                {copy.approvalHistory}
              </div>
              <ul className="wb-history-list">
                {(live.history ?? []).map((ev, i) => (
                  <li key={i}>
                    {fullTime(ev.at_ms)} — {ev.from ?? "∅"} → {ev.to}
                    {ev.actor ? ` (${ev.actor})` : ""}
                    {ev.reason ? ` · ${ev.reason}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        <div className="wb-modal-foot">
          <button className="wb-btn" type="button" onClick={onClose} disabled={busy !== null}>
            {copy.approvalCancel}
          </button>
          <button className="wb-btn danger" type="button" onClick={() => void reject()} disabled={!pending || busy !== null}>
            {busy === "reject" ? copy.approvalRejecting : copy.approvalReject}
          </button>
          <button
            className="wb-btn primary"
            type="button"
            onClick={() => void approve()}
            disabled={!canApprove}
            data-testid="approve-button"
          >
            <ApproveIcon /> {busy === "approve" ? copy.approvalApproving : copy.approvalApprove}
          </button>
        </div>
      </div>
    </div>
  );
}
