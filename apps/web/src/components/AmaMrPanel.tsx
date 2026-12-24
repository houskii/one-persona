/**
 * AMA & MR Review panel (Phase 6C) — mounted inside Approvals & Autopilot.
 *
 *  - Toggle AMA enabled (PATCH /ama/config requires context:read + action:policy).
 *  - Inspect / add / remove AMA trigger rules.
 *  - View detected harnesses and recent runs (Stop button for running runs).
 *  - MR Status / Preview quick-check form: read-only preview by default; an
 *    explicit confirmation checkbox is required to run `mr_approve`.
 *
 * ZERO raw-HTML injection: all text is rendered as React text.
 */
import { useCallback, useEffect, useState } from "react";

import { api } from "../api/client";
import { copy } from "../lib/copy";
import type { AmaConfig, AmaHarnessInfo, AmaRule, AmaRuleMode, AmaRunRecord, MrReviewResult } from "../api/types";

export interface AmaMrPanelProps {
  refreshTick: number;
  onToast: (message: string) => void;
}

interface RuleDraft {
  id: string;
  name: string;
  trigger_prefix: string;
  harness: string;
  mode: AmaRuleMode;
}

const EMPTY_DRAFT: RuleDraft = { id: "", name: "", trigger_prefix: "/ama", harness: "llm-api", mode: "reply" };

export function AmaMrPanel({ refreshTick, onToast }: AmaMrPanelProps) {
  const [config, setConfig] = useState<AmaConfig | null>(null);
  const [harnesses, setHarnesses] = useState<AmaHarnessInfo[]>([]);
  const [runs, setRuns] = useState<AmaRunRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<RuleDraft>(EMPTY_DRAFT);

  const [mrQuery, setMrQuery] = useState("");
  const [mrConfirm, setMrConfirm] = useState(false);
  const [mrBusy, setMrBusy] = useState(false);
  const [mrResult, setMrResult] = useState<MrReviewResult | null>(null);
  const [mrError, setMrError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [cfg, hs, rs] = await Promise.all([
        api.amaConfig(),
        api.amaHarnesses().catch(() => ({ items: [] as AmaHarnessInfo[] })),
        api.amaRuns(20).catch(() => ({ items: [] as AmaRunRecord[] })),
      ]);
      setConfig(cfg);
      setHarnesses(hs.items ?? []);
      setRuns(rs.items ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaLoadFailed);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const saveRules = async (rules: AmaRule[]) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateAmaConfig({ rules });
      setConfig(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaUpdateFailed);
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async () => {
    if (!config) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateAmaConfig({ enabled: !config.enabled });
      setConfig(updated);
      onToast(updated.enabled ? copy.amaToggledOn : copy.amaToggledOff);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaStatusFailed);
    } finally {
      setBusy(false);
    }
  };

  const addRule = async () => {
    if (!config) return;
    const id = draft.id.trim() || `rule_${Date.now().toString(36)}`;
    const name = draft.name.trim() || id;
    const trigger = draft.trigger_prefix.trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
      setError(copy.amaRuleIdError);
      return;
    }
    if (trigger === "" || /\s/.test(trigger)) {
      setError(copy.amaTriggerError);
      return;
    }
    const rule: AmaRule = {
      id,
      name,
      enabled: true,
      trigger_prefix: trigger,
      harness: draft.harness.trim() || "llm-api",
      mode: draft.mode,
    };
    if (config.rules.some((r) => r.id === id)) {
      setError(`${copy.amaRuleExists}（${id}）`);
      return;
    }
    await saveRules([...config.rules, rule]);
    setDraft(EMPTY_DRAFT);
  };

  const removeRule = async (id: string) => {
    if (!config) return;
    await saveRules(config.rules.filter((r) => r.id !== id));
  };

  const toggleRule = async (rule: AmaRule) => {
    if (!config) return;
    await saveRules(config.rules.map((r) => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r)));
  };

  const stopRun = async (runId: string) => {
    try {
      await api.stopAmaRun(runId);
      onToast(copy.amaStopRequested);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaStopFailed);
    }
  };

  const preview = async () => {
    const query = mrQuery.trim();
    if (!query || mrBusy) return;
    setMrBusy(true);
    setMrError(null);
    setMrResult(null);
    try {
      setMrResult(await api.mrPreview({ query }));
    } catch (err) {
      setMrError(err instanceof Error ? err.message : copy.amaMrPreviewFailed);
    } finally {
      setMrBusy(false);
    }
  };

  const runApprove = async () => {
    const query = mrQuery.trim();
    if (!query || mrBusy) return;
    if (!mrConfirm) {
      setMrError(copy.amaMrNeedConfirm);
      return;
    }
    setMrBusy(true);
    setMrError(null);
    setMrResult(null);
    try {
      setMrResult(await api.mrRun({ query, kind: "mr_approve", preview: false, confirm: true }));
    } catch (err) {
      setMrError(err instanceof Error ? err.message : copy.amaMrApproveFailed);
    } finally {
      setMrBusy(false);
    }
  };

  return (
    <div className="wb-island wb-ama-panel" data-testid="ama-panel">
      <div className="wb-view-head">
        <div>
          <h2>{copy.amaTitle}</h2>
          <div className="sub">{copy.amaSubtitle}</div>
        </div>
        <button type="button" className="wb-btn sm" onClick={() => void load()} disabled={busy}>
          {copy.amaRefresh}
        </button>
      </div>

      {error ? (
        <div className="wb-login-error" role="alert" data-testid="ama-error">
          {error}
        </div>
      ) : null}

      {/* ---- AMA toggle + rules ---- */}
      <div className="wb-card" data-testid="ama-config-card">
        <div className="wb-card-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          AMA
          <label className="wb-ama-toggle" style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="checkbox"
              checked={config?.enabled ?? false}
              onChange={() => void toggleEnabled()}
              disabled={busy || !config}
              aria-label={copy.amaEnableAria}
              data-testid="ama-enabled-toggle"
            />
            <span className="wb-tag">{config?.enabled ? copy.amaEnabled : copy.amaDisabled}</span>
          </label>
        </div>

        <div className="wb-ama-rules" data-testid="ama-rules">
          {(config?.rules ?? []).length === 0 ? (
            <div className="wb-empty" style={{ padding: "6px 0" }}>
              {copy.amaNoRules}
            </div>
          ) : null}
          {(config?.rules ?? []).map((rule) => (
            <div key={rule.id} className="wb-ama-rule" data-testid={`ama-rule-${rule.id}`}>
              <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={rule.enabled}
                  onChange={() => void toggleRule(rule)}
                  disabled={busy}
                  aria-label={`${copy.amaEnableAria} ${rule.id}`}
                  data-testid={`ama-rule-toggle-${rule.id}`}
                />
                <span className="wb-ama-rule-name">{rule.name}</span>
                <span className="wb-tag muted">{rule.trigger_prefix}</span>
                <span className="wb-tag">{rule.harness}</span>
                <span className="wb-tag signal">{rule.mode}</span>
              </label>
              <button
                type="button"
                className="wb-btn sm danger"
                onClick={() => void removeRule(rule.id)}
                disabled={busy}
                data-testid={`ama-rule-remove-${rule.id}`}
              >
                {copy.amaRemove}
              </button>
            </div>
          ))}
        </div>

        <div className="wb-form-row" data-testid="ama-rule-form">
          <label className="wb-field">
            <span>{copy.amaRuleId}</span>
            <input
              className="wb-input"
              value={draft.id}
              onChange={(e) => setDraft({ ...draft, id: e.target.value })}
              placeholder="q1"
              data-testid="ama-rule-id"
            />
          </label>
          <label className="wb-field">
            <span>{copy.amaRuleName}</span>
            <input
              className="wb-input"
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder="Q&A"
              data-testid="ama-rule-name"
            />
          </label>
          <label className="wb-field">
            <span>{copy.amaRuleTrigger}</span>
            <input
              className="wb-input"
              value={draft.trigger_prefix}
              onChange={(e) => setDraft({ ...draft, trigger_prefix: e.target.value })}
              placeholder="/ama"
              data-testid="ama-rule-trigger"
            />
          </label>
          <label className="wb-field">
            <span>{copy.amaRuleHarness}</span>
            <input
              className="wb-input"
              value={draft.harness}
              onChange={(e) => setDraft({ ...draft, harness: e.target.value })}
              placeholder="llm-api"
              data-testid="ama-rule-harness"
            />
          </label>
          <label className="wb-field">
            <span>{copy.amaRuleMode}</span>
            <select
              className="wb-select"
              value={draft.mode}
              onChange={(e) => setDraft({ ...draft, mode: e.target.value as AmaRuleMode })}
              data-testid="ama-rule-mode"
            >
              <option value="reply">{copy.amaRuleModeReply}</option>
              <option value="mr_status">{copy.amaRuleModeMrStatus}</option>
              <option value="mr_approve">{copy.amaRuleModeMrApprove}</option>
            </select>
          </label>
          <button
            type="button"
            className="wb-btn primary"
            onClick={() => void addRule()}
            disabled={busy || !config}
            data-testid="ama-rule-add"
          >
            {copy.amaAddRule}
          </button>
        </div>
      </div>

      {/* ---- Harnesses ---- */}
      <div className="wb-card" data-testid="ama-harnesses-card">
        <div className="wb-card-title">{copy.amaDetectedHarnesses}</div>
        {harnesses.length === 0 ? (
          <div className="wb-empty" style={{ padding: "6px 0" }}>
            {copy.amaNoHarnesses}
          </div>
        ) : (
          <div className="wb-topic-chips">
            {harnesses.map((h) => (
              <span key={h.id} className={`wb-tag ${h.available ? "ok" : "muted"}`} data-testid={`ama-harness-${h.id}`}>
                {h.id} · {h.available ? copy.amaHarnessAvailable : copy.amaHarnessUnavailable}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* ---- Recent runs ---- */}
      <div className="wb-card" data-testid="ama-runs-card">
        <div className="wb-card-title">{copy.amaRecentRuns}</div>
        {runs.length === 0 ? (
          <div className="wb-empty" style={{ padding: "6px 0" }}>
            {copy.amaNoRuns}
          </div>
        ) : (
          <div className="wb-ama-runs">
            {runs.map((run) => (
              <div key={run.run_id} className="wb-ama-run" data-testid={`ama-run-${run.run_id}`}>
                <div className="wb-ama-run-top">
                  <span className="wb-tag">{run.rule_id || run.harness}</span>
                  <span className={`wb-tag ${run.status === "running" ? "warn" : run.status === "completed" ? "ok" : "danger"}`}>
                    {run.status}
                  </span>
                  <span className="wb-ama-run-query">{run.query}</span>
                  {run.status === "running" ? (
                    <button
                      type="button"
                      className="wb-btn sm danger"
                      onClick={() => void stopRun(run.run_id)}
                      data-testid={`ama-run-stop-${run.run_id}`}
                    >
                      {copy.amaStop}
                    </button>
                  ) : null}
                </div>
                {run.reply ? <div className="wb-ama-run-reply">{run.reply}</div> : null}
                {run.error ? <div className="wb-ama-run-error">{run.error}</div> : null}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ---- MR Status / Preview ---- */}
      <div className="wb-card" data-testid="mr-panel">
        <div className="wb-card-title">{copy.amaMrStatusPreview}</div>
        <div className="wb-field">
          <span>{copy.amaMrLinkLabel}</span>
          <input
            className="wb-input"
            value={mrQuery}
            onChange={(e) => setMrQuery(e.target.value)}
            placeholder="https://devops.example.com/org/devops/123/code/detail/456"
            data-testid="mr-query-input"
          />
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 6, margin: "8px 0", fontSize: 12 }}>
          <input
            type="checkbox"
            checked={mrConfirm}
            onChange={(e) => setMrConfirm(e.target.checked)}
            data-testid="mr-confirm-checkbox"
          />
          <span>{copy.amaMrConfirm}</span>
        </label>
        <div className="wb-form-row">
          <button
            type="button"
            className="wb-btn"
            onClick={() => void preview()}
            disabled={mrBusy || mrQuery.trim() === ""}
            data-testid="mr-preview-button"
          >
            {mrBusy ? copy.amaMrPreviewChecking : copy.amaMrPreviewButton}
          </button>
          <button
            type="button"
            className="wb-btn primary"
            onClick={() => void runApprove()}
            disabled={mrBusy || mrQuery.trim() === "" || !mrConfirm}
            data-testid="mr-approve-button"
          >
            {copy.amaMrApproveButton}
          </button>
        </div>
        {mrError ? (
          <div className="wb-login-error" role="alert" data-testid="mr-error">
            {mrError}
          </div>
        ) : null}
        {mrResult ? (
          <div className="wb-ama-run" data-testid="mr-result">
            <div className="wb-ama-run-top">
              <span className={`wb-tag ${mrResult.ok ? "ok" : "danger"}`}>{mrResult.outcome}</span>
              {mrResult.mr_id ? <span className="wb-tag muted">MR {mrResult.mr_id}</span> : null}
            </div>
            <div className="wb-ama-run-reply">{mrResult.message}</div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
