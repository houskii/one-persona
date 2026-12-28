import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, relativeTime } from "../lib/copy";
import type { ApprovalRecord } from "../api/types";
import { type ApprovalOutcome, ApprovalModal, riskBadgeClass } from "./ApprovalModal";
import { ApproveIcon } from "./Icons";
import { AutoReplyPanel } from "./AutoReplyPanel";
import { AmaMrPanel } from "./AmaMrPanel";

export interface ApprovalsViewProps {
  channelLabel?: string;
  onToast: (message: string) => void;
  refreshTick: number;
  /** Optional externally-opened approval (e.g. from the composer flow). */
  externalApproval: ApprovalRecord | null;
  onClearExternalApproval: () => void;
}

type AutopilotSection = "history" | "approvals" | "ama" | "auto";

const STATE_ORDER = ["pending_approval", "proposed", "executing", "awaiting_receipt"];

export function ApprovalsView({
  channelLabel,
  onToast,
  refreshTick,
  externalApproval,
  onClearExternalApproval,
}: ApprovalsViewProps) {
  const [section, setSection] = useState<AutopilotSection>(externalApproval ? "approvals" : "history");
  const [revision, setRevision] = useState(0);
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

  const onResolved = (id: string, outcome: ApprovalOutcome) => {
    onToast({
      approved: copy.approvalsApprovedToast,
      rejected: copy.approvalsRejectedToast,
      pendingReceipt: "已受理，等待回执确认。请勿重复发送。",
      failed: "执行未确认成功，请先核对审批记录。",
    }[outcome]);
    if (externalApproval?.id === id) onClearExternalApproval();
    void load();
  };

  return (
    <section className="autopilot-shell space-anim-enter" id="autopilot-shell" data-testid="approvals-view">
      <header className="autopilot-header">
        <div className="autopilot-header-title">
          <h1>{copy.tabApprovals}</h1>
          <div className="autopilot-seg" role="tablist" aria-label="分身引擎子模块">
            <button
              type="button"
              role="tab"
              aria-selected={section === "history"}
              onClick={() => setSection("history")}
            >
              执行历史
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={section === "ama"}
              onClick={() => setSection("ama")}
            >
              快捷指令 · AMA
            </button>
            <button type="button" role="tab" aria-selected={section === "auto"} onClick={() => setSection("auto")}>
              自动回复策略
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={section === "approvals"}
              onClick={() => setSection("approvals")}
            >
              审批队列 ({pendingCount})
            </button>
          </div>
        </div>
        <div className="workbench-actions">
          {section !== "auto" && channelLabel ? <span className="tag pinned">生效通道：{channelLabel}</span> : null}
          <button type="button" className="workbench-action" onClick={() => { void load(); setRevision(n => n + 1); }} disabled={loading}>
            {loading ? copy.approvalsRefreshing : copy.approvalsRefresh}
          </button>
        </div>
      </header>

      <div className="autopilot-body">
        {section === "auto" ? <AutoReplyPanel key={revision} onToast={onToast} /> : section !== "approvals" ? <AmaMrPanel history={section === "history"} refreshTick={refreshTick + revision} onToast={onToast} /> :
        <div className="settings-inner" style={{ maxWidth: "100%", display: "flex", flexDirection: "column", gap: 14 }}>
          {error ? (
            <div className="wb-login-error" role="alert">
              {error}
            </div>
          ) : null}


            <div className="settings-card">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                <h2 style={{ margin: 0 }}>
                  L4 外发审批队列
                  <span className="card-tag num" style={{ marginLeft: 8 }}>
                    {pendingCount} {copy.approvalsSubtitlePending} · {copy.approvalsSubtitleTotal} {sorted.length}
                  </span>
                </h2>
              </div>

              {!loading && sorted.length === 0 ? (
                <p className="empty">{copy.approvalsEmpty}</p>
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
                        <span className="tag">{a.transport}</span>
                        <span className={`tag ${a.state === "pending_approval" ? "warn" : a.state === "verified" ? "pinned" : ""}`}>
                          {a.state}
                        </span>
                        <span className="tag pinned" style={{ marginLeft: "auto" }}>
                          {a.action}
                        </span>
                      </div>
                      <h3>{a.preview?.target?.title ?? a.preview?.target?.conversation_urn ?? a.source_id}</h3>
                      <div className="wb-approval-summary">{a.preview?.summary ?? `${a.action} · ${a.source_id}`}</div>
                      <div className="wb-approval-foot">
                        <span>
                          {a.source_id} · {relativeTime(a.updated_at_ms)}
                        </span>
                        <span className="workbench-action" style={{ minHeight: 26, padding: "2px 10px" }}>
                          <ApproveIcon size={12} /> {copy.approvalsReview}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
        </div>}
      </div>

      {modalApproval ? (
        <ApprovalModal key={modalApproval.id} approval={modalApproval} onClose={closeModal} onResolved={onResolved} />
      ) : null}
    </section>
  );
}
