/**
 * Historical Backfill & Custom Analysis panel — embedded in the Intelligence &
 * Graph space (Phase 6B).
 *
 * - Conversation selector (populated from the loaded conversations).
 * - Backfill time-range selector (`24h` / `7d` / `30d`), `Skip already analyzed`
 *   toggle, **Start Backfill** button.
 * - Live job progress indicator (`processed_batches / total_batches`, status
 *   badge, **Cancel** button) reacting to SSE `backfill.*` frames.
 * - Custom Analysis form (`instruction` textarea, message count selector,
 *   `Suggest reply draft` checkbox, **Run Analysis** button) showing the result
 *   + an optional copyable reply draft (propose-only, never sent).
 * - Saved backfill/custom analysis cards with **Delete**.
 *
 * Every piece of server text is rendered as a React text node — ZERO raw HTML
 * injection sinks.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { copy, relativeTime } from "../lib/copy";
import type {
  AnalysisRecord,
  BackfillJob,
  Conversation,
  CustomAnalysisRecord,
} from "../api/types";
import { BoltIcon, CopyIcon, TrashIcon } from "./Icons";

export interface BackfillFrameEvent {
  /** `backfill.started` | `backfill.progress` | `backfill.completed` | `backfill.failed` | `backfill.cancelled` */
  event_type: string;
  data: Partial<BackfillJob> & { job_id?: string };
}

export interface AnalysisPanelProps {
  conversations: Conversation[];
  selectedUrn?: string;
  onSelection?: (urn: string) => void;
  onToast: (message: string) => void;
  /** Live `backfill.*` frames forwarded from `/api/v1/stream`. */
  backfillFrames?: BackfillFrameEvent[];
  refreshTick?: number;
}

type RangeKey = "24h" | "7d" | "30d" | "today" | "yesterday" | "3d" | "custom";
const RANGE_MS = {
  "3d": 3 * 86400000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

const COUNT_OPTIONS = [20, 50, 100, 200];

function statusTone(status: string | undefined): string {
  if (status === "completed") return "ok";
  if (status === "failed") return "danger";
  if (status === "cancelled") return "warn";
  if (status === "running" || status === "queued") return "signal";
  return "muted";
}

function isActive(job: BackfillJob | null): boolean {
  return job !== null && (job.status === "queued" || job.status === "running");
}

// Hand-rolled clipboard copy (keeps it testable with jsdom's navigator).
async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  return false;
}

export function AnalysisPanel(props: AnalysisPanelProps) {
  const [local, setLocal] = useState("");
  const selected = props.selectedUrn || local || props.conversations[0]?.urn || "";
  const available = props.conversations.some(c => c.urn === selected);
  return <ConversationAnalysis key={selected} {...props} conversationUrn={available ? selected : ""}
    onSelection={props.onSelection ?? setLocal} />;
}

function ConversationAnalysis({ conversations, conversationUrn, onSelection, onToast, backfillFrames, refreshTick = 0 }:
  AnalysisPanelProps & { conversationUrn: string; onSelection: (urn: string) => void }) {
  const today = new Date().toLocaleDateString("sv-SE");
  const [startDate,setStartDate] = useState(today);
  const [endDate,setEndDate] = useState(today);
  const [range, setRange] = useState<RangeKey>("7d");
  const [skipAnalyzed, setSkipAnalyzed] = useState(true);
  const [starting, setStarting] = useState(false);
  const [job, setJob] = useState<BackfillJob | null>(null);

  const [instruction, setInstruction] = useState("");
  const [count, setCount] = useState<number>(50);
  const [wantReply, setWantReply] = useState(false);
  const [runningCustom, setRunningCustom] = useState(false);
  const [customResult, setCustomResult] = useState<CustomAnalysisRecord | null>(null);

  const [analyses, setAnalyses] = useState<AnalysisRecord[]>([]);
  const [customs, setCustoms] = useState<CustomAnalysisRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const loadSaved = useCallback(async () => {
    if (!conversationUrn) return;
    setLoading(true);
    try {
      const [a, c] = await Promise.all([
        api.analyses(conversationUrn ? { conversation_urn: conversationUrn, limit: 100 } : { limit: 100 }),
        api.customAnalyses(conversationUrn ? { conversation_urn: conversationUrn, limit: 50 } : { limit: 50 }),
      ]);
      setAnalyses((a.items ?? []).filter(item => item.conversation_urn === conversationUrn));
      setCustoms((c.items ?? []).filter(item => item.conversation_urn === conversationUrn));
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisLoadFailed);
    } finally {
      setLoading(false);
    }
  }, [conversationUrn, onToast]);

  useEffect(() => {
    void loadSaved();
  }, [loadSaved, refreshTick]);

  // Poll the backfill status for the selected conversation; merge with SSE frames.
  const loadStatus = useCallback(async () => {
    try {
      if (!conversationUrn) return;
      const res = await api.backfillStatus(conversationUrn);
      if (res.job?.conversation_urn === conversationUrn) setJob(res.job);
    } catch {
      /* non-fatal */
    }
  }, [conversationUrn]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // React to SSE `backfill.*` frames forwarded from the live stream.
  useEffect(() => {
    if (!backfillFrames || backfillFrames.length === 0) return;
    for (const frame of backfillFrames) {
      const data = frame.data ?? {};
      if (!conversationUrn || data.conversation_urn !== conversationUrn) continue;
      setJob((prev) => {
        if (prev && data.job_id && data.job_id !== prev.id) return prev;
        const next: BackfillJob = {
          id: data.id ?? data.job_id ?? prev?.id ?? "",
          conversation_urn: data.conversation_urn ?? prev?.conversation_urn ?? conversationUrn,
          source_id: data.source_id ?? prev?.source_id ?? "",
          start_ms: data.start_ms ?? prev?.start_ms ?? 0,
          end_ms: data.end_ms ?? prev?.end_ms ?? 0,
          skip_analyzed: data.skip_analyzed ?? prev?.skip_analyzed ?? true,
          batch_size: data.batch_size ?? prev?.batch_size ?? 100,
          max_messages: data.max_messages ?? prev?.max_messages ?? 2000,
          status: data.status ?? prev?.status ?? "running",
          fetched: data.fetched ?? prev?.fetched ?? 0,
          skipped: data.skipped ?? prev?.skipped ?? 0,
          total_messages: data.total_messages ?? prev?.total_messages ?? 0,
          total_batches: data.total_batches ?? prev?.total_batches ?? 0,
          completed_batches: data.completed_batches ?? prev?.completed_batches ?? 0,
          created_ids: data.created_ids ?? prev?.created_ids ?? [],
          truncated: data.truncated ?? prev?.truncated ?? false,
          ...(data.error ?? prev?.error ? { error: data.error ?? prev?.error } : {}),
          started_at_ms: data.started_at_ms ?? prev?.started_at_ms ?? Date.now(),
          updated_at_ms: data.updated_at_ms ?? Date.now(),
          ...(data.finished_at_ms ?? prev?.finished_at_ms ? { finished_at_ms: data.finished_at_ms ?? prev?.finished_at_ms } : {}),
        };
        return next;
      });
      if (frame.event_type === "backfill.completed" || frame.event_type === "backfill.failed") {
        void loadSaved();
      }
    }
  }, [backfillFrames, conversationUrn, loadSaved]);

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.urn === conversationUrn) ?? null,
    [conversations, conversationUrn],
  );

  useEffect(() => {
    if (!job || !isActive(job)) return;
    let stopped = false;
    const poll = setInterval(async () => {
      try {
        const res = await api.backfillStatus(conversationUrn);
        const current = res.jobs.find(j => j.id === job.id);
        if (stopped || !current || current.conversation_urn !== conversationUrn) return;
        setJob(prev => prev?.id === current.id && isActive(prev) ? current : prev);
        if (!isActive(current)) void loadSaved();
      } catch { /* retry on next tick */ }
    }, 1500);
    return () => { stopped = true; clearInterval(poll); };
  }, [conversationUrn, job?.id, job?.status, loadSaved]);

  const [agent,setAgent] = useState("");
  const [engines,setEngines] = useState<string[]>([]);
  useEffect(() => {
    void api.amaHarnesses().then(res => setEngines(res.items.filter(h => h.available).map(h=>h.id))).catch(()=>{});
  }, []);
  const startBackfill = async () => {
    if (!conversationUrn) {
      onToast(copy.analysisSelectConversation);
      return;
    }
    setStarting(true);
    try {
      const now = Date.now();
      const midnight = new Date(today + "T00:00:00");
      const until = new Date(endDate + "T00:00:00");
      until.setDate(until.getDate()+1);
      const end = range==="custom" ? Math.min(now,until.getTime()-1) : range==="yesterday" ? midnight.getTime()-1 : now;
      const start = range==="custom" ? new Date(startDate + "T00:00:00").getTime() :
        range==="today" ? midnight.getTime() : range==="yesterday" ? midnight.setDate(midnight.getDate()-1) : now - RANGE_MS[range];
      if (!(start < end)) { onToast("请选择有效的起止日期"); return; }
      const started = await api.startBackfill({
        conversation_urn: conversationUrn,
        ...(agent ? {agent} : {}),
        ...(selectedConversation?.source_id ? { source_id: selectedConversation.source_id } : {}),
        start_ms: start,
        end_ms: end,
        skip_analyzed: skipAnalyzed,
      });
      setJob(started);
      onToast(copy.analysisBackfillStarted);
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisStartFailed);
    } finally {
      setStarting(false);
    }
  };

  const cancelBackfill = async () => {
    if (!job) return;
    try {
      const res = await api.cancelBackfill(job.id);
      if (res.job) setJob(res.job);
      onToast(copy.analysisBackfillCancelled);
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisCancelFailed);
    }
  };

  const runCustom = async () => {
    const trimmed = instruction.trim();
    if (!conversationUrn) {
      onToast(copy.analysisSelectConversation);
      return;
    }
    if (!trimmed) {
      onToast(copy.analysisEnterInstruction);
      return;
    }
    setRunningCustom(true);
    try {
      const record = await api.runCustomAnalysis({
        conversation_urn: conversationUrn,
        ...(agent ? {agent} : {}),
        ...(selectedConversation?.source_id ? { source_id: selectedConversation.source_id } : {}),
        instruction: trimmed,
        count,
        want_reply: wantReply,
      });
      setCustomResult(record);
      onToast(copy.analysisCustomDone);
      await loadSaved();
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisCustomFailed);
    } finally {
      setRunningCustom(false);
    }
  };

  const deleteAnalysis = async (id: string) => {
    setDeletingId(id);
    try {
      await api.deleteAnalysis(id);
      setAnalyses((prev) => prev.filter((a) => a.id !== id));
      onToast(copy.analysisDeleted);
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisDeleteFailed);
    } finally {
      setDeletingId(null);
    }
  };

  const deleteCustom = async (id: string) => {
    setDeletingId(id);
    try {
      await api.deleteCustomAnalysis(id);
      setCustoms((prev) => prev.filter((c) => c.id !== id));
      if (customResult?.id === id) setCustomResult(null);
      onToast(copy.analysisCustomDeleted);
    } catch (err) {
      onToast(err instanceof Error ? err.message : copy.analysisCustomDeleteFailed);
    } finally {
      setDeletingId(null);
    }
  };

  const copyDraft = async (text: string) => {
    const ok = await copyText(text);
    onToast(ok ? copy.analysisCopied : copy.analysisCopyFailed);
  };

  const jobActive = isActive(job);
  const pct = job && job.total_batches > 0 ? Math.min(100, Math.round((job.completed_batches / job.total_batches) * 100)) : 0;

  return (
    <section className="wb-analysis-panel" data-testid="analysis-panel" aria-label={copy.analysisTitle}>
      <div className="wb-side-head">
        <h2>{copy.analysisTitle}</h2>
        <button
          type="button"
          className="workbench-action wb-btn sm ghost"
          onClick={() => void loadSaved()}
          disabled={loading}
          data-testid="analysis-refresh"
        >
          {copy.analysisRefresh}
        </button>
      </div>

      <div className="wb-analysis-form" data-testid="backfill-form">
        <div className="wb-analysis-row">
          <label className="wb-analysis-field">
            <span>{copy.analysisConversation}</span>
            <select
              className="workbench-input wb-select"
              value={conversationUrn}
              onChange={(e) => onSelection(e.target.value)}
              aria-label={copy.analysisConversationAria}
              data-testid="backfill-conversation"
            >
              {!conversationUrn ? <option value="">{copy.analysisNoConversations}</option> : null}
              {conversations.map((c) => (
                <option key={c.urn} value={c.urn}>
                  {c.title || c.native_id}
                </option>
              ))}
            </select>
          </label>
          <label className="wb-analysis-field">
            <span>分析策略 · 补分析与自定义分析</span>
            <select className="workbench-input wb-select" aria-label="分析引擎" value={agent} onChange={e=>setAgent(e.target.value)}>
              <option value="">默认分析策略</option>
              {engines.map(id=><option value={id} key={id}>Agent · {id}</option>)}
            </select>
          </label>
          <label className="wb-analysis-field">
            <span>{copy.analysisTimeRange}</span>
            <select
              className="workbench-input wb-select"
              value={range}
              onChange={(e) => setRange(e.target.value as RangeKey)}
              aria-label={copy.analysisTimeRangeAria}
              data-testid="backfill-range"
            >
              <option value="today">今天</option>
              <option value="yesterday">昨天</option>
              <option value="3d">近 3 天</option>
              <option value="custom">自定义日期</option>
              <option value="24h">{copy.analysisLast24h}</option>
              <option value="7d">{copy.analysisLast7d}</option>
              <option value="30d">{copy.analysisLast30d}</option>
            </select>
          </label>
        </div>
        <div className="backfill-row">
          <div className="backfill-presets" role="group" aria-label="补分析时间范围">
            {(["today","yesterday","3d","7d","custom"] as const).map((r,i) => <button key={r} aria-pressed={range===r}
              onClick={()=>setRange(r)}>{["今天","昨天","近 3 天","近 7 天","自定义"][i]}</button>)}
          </div>
          {range==="custom" && <span className="backfill-dates">
            <input type="date" value={startDate} max={endDate} aria-label="开始日期" onChange={e=>setStartDate(e.target.value)}/>
            至 <input type="date" value={endDate} min={startDate} max={today} aria-label="结束日期" onChange={e=>setEndDate(e.target.value)}/>
          </span>}
        </div>
        <label className="wb-analysis-toggle">
          <input
            type="checkbox"
            checked={skipAnalyzed}
            onChange={(e) => setSkipAnalyzed(e.target.checked)}
            data-testid="backfill-skip-analyzed"
          />
          <span>{copy.analysisSkipAnalyzed}</span>
        </label>
        <div className="wb-analysis-actions">
          <button
            type="button"
            className="workbench-action wb-btn sm primary"
            onClick={() => void startBackfill()}
            disabled={starting || !conversationUrn || jobActive}
            data-testid="backfill-start"
          >
            <BoltIcon size={13} /> {starting ? copy.analysisStarting : copy.analysisStart}
          </button>
          {jobActive ? (
            <button
              type="button"
              className="workbench-action wb-btn sm danger"
              onClick={() => void cancelBackfill()}
              data-testid="backfill-cancel"
            >
              {copy.analysisCancel}
            </button>
          ) : null}
        </div>

        {job ? (
          <div className="wb-analysis-progress" data-testid="backfill-progress">
            <div className="wb-analysis-progress-head">
              <span className={`tag wb-tag ${statusTone(job.status)}`} data-testid="backfill-status">
                {job.status}
              </span>
              <span className="wb-analysis-count" data-testid="backfill-batches">
                {job.completed_batches} / {job.total_batches} {copy.analysisBatches}
              </span>
              <span className="wb-analysis-count" data-testid="backfill-messages">
                {job.total_messages} {copy.analysisMessages}
              </span>
              {job.skipped > 0 ? (
                <span className="wb-analysis-count" data-testid="backfill-skipped">
                  {job.skipped} {copy.analysisSkipped}
                </span>
              ) : null}
            </div>
            <div className="wb-analysis-bar" aria-hidden="true">
              <div className="wb-analysis-bar-fill" style={{ width: `${pct}%` }} />
            </div>
            {job.error ? (
              <div className="wb-analysis-error" role="alert" data-testid="backfill-error">
                {job.error}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="wb-analysis-form" data-testid="custom-form">
        <div className="wb-analysis-subhead">{copy.analysisCustomTitle}</div>
        <label className="wb-analysis-field">
          <span>{copy.analysisInstruction}</span>
          <textarea
            className="workbench-input wb-textarea"
            rows={3}
            placeholder={copy.analysisInstructionPlaceholder}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            aria-label={copy.analysisInstructionAria}
            data-testid="custom-instruction"
          />
        </label>
        <div className="wb-analysis-row">
          <label className="wb-analysis-field">
            <span>{copy.analysisMessageCount}</span>
            <select
              className="workbench-input wb-select"
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
              aria-label={copy.analysisMessageCountAria}
              data-testid="custom-count"
            >
              {COUNT_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label className="wb-analysis-toggle">
            <input
              type="checkbox"
              checked={wantReply}
              onChange={(e) => setWantReply(e.target.checked)}
              data-testid="custom-want-reply"
            />
            <span>{copy.analysisSuggestReply}</span>
          </label>
        </div>
        <div className="wb-analysis-actions">
          <button
            type="button"
            className="workbench-action wb-btn sm primary"
            onClick={() => void runCustom()}
            disabled={runningCustom || !conversationUrn}
            data-testid="custom-run"
          >
            {runningCustom ? copy.analysisRunning : copy.analysisRun}
          </button>
        </div>

        {customResult ? (
          <article className="analysis-card wb-analysis-card" data-testid="custom-result">
            <div className="wb-memory-head">
              <span className="tag wb-tag signal">{copy.tagCustom}</span>
              <strong>{customResult.instruction}</strong>
            </div>
            <div className="wb-memory-text">
              <span data-testid="custom-result-summary">{customResult.summary}</span>
            </div>
            {customResult.suggested_reply ? (
              <div className="wb-analysis-draft" data-testid="custom-draft">
                <div className="wb-analysis-draft-head">
                  <span className="tag wb-tag warn">{copy.analysisDraftNotSent}</span>
                  <button
                    type="button"
                    className="workbench-action wb-btn sm ghost"
                    onClick={() => void copyDraft(customResult.suggested_reply ?? "")}
                    data-testid="custom-draft-copy"
                  >
                    <CopyIcon size={12} /> {copy.analysisCopy}
                  </button>
                </div>
                <div className="wb-memory-text" data-testid="custom-draft-text">
                  {customResult.suggested_reply}
                </div>
              </div>
            ) : null}
          </article>
        ) : null}
      </div>

      <div className="wb-analysis-saved" data-testid="saved-analyses">
        <div className="wb-analysis-subhead">{copy.analysisSavedTitle}</div>
        {!loading && analyses.length === 0 && customs.length === 0 ? (
          <div className="wb-empty">{copy.analysisEmptySaved}</div>
        ) : null}
        {analyses.map((a) => (
          <article key={a.id} className="analysis-card wb-analysis-card" data-testid="analysis-card">
            <div className="wb-memory-head">
              <span className={`tag wb-tag ${a.kind === "merged" ? "signal" : "ok"}`} data-testid="analysis-kind">
                {a.kind}
              </span>
              <strong>{a.day || a.conversation_urn}</strong>
              <button
                type="button"
                className="workbench-action wb-btn sm danger"
                onClick={() => void deleteAnalysis(a.id)}
                disabled={deletingId === a.id}
                data-testid="analysis-delete"
                aria-label={`${copy.analysisDeleteAria} ${a.id}`}
              >
                <TrashIcon size={12} /> {copy.analysisDelete}
              </button>
            </div>
            <div className="wb-memory-text">
              <span data-testid="analysis-summary">{a.summary}</span>
            </div>
            <div className="wb-memory-meta">
              <span>{a.source_id}</span>
              <span>{a.message_count} {copy.analysisMessages}</span>
              <span>{relativeTime(a.created_at_ms)}</span>
              {a.topics.slice(0, 4).map((t) => (
                <span key={t}>#{t}</span>
              ))}
            </div>
          </article>
        ))}
        {customs.map((c) => (
          <article key={c.id} className="analysis-card wb-analysis-card" data-testid="custom-analysis-card">
            <div className="wb-memory-head">
              <span className="tag wb-tag signal">{copy.tagCustom}</span>
              <strong>{c.instruction}</strong>
              <button
                type="button"
                className="workbench-action wb-btn sm danger"
                onClick={() => void deleteCustom(c.id)}
                disabled={deletingId === c.id}
                data-testid="custom-delete"
                aria-label={`${copy.analysisCustomDeleteAria} ${c.id}`}
              >
                <TrashIcon size={12} /> {copy.analysisDelete}
              </button>
            </div>
            <div className="wb-memory-text">
              <span data-testid="custom-analysis-summary">{c.summary}</span>
            </div>
            {c.suggested_reply ? (
              <div className="wb-analysis-draft">
                <span className="tag wb-tag warn">{copy.analysisDraftNotSent}</span>
                <div className="wb-memory-text" data-testid="custom-analysis-draft">{c.suggested_reply}</div>
              </div>
            ) : null}
            <div className="wb-memory-meta">
              <span>{c.message_count} {copy.analysisMessages}</span>
              <span>{relativeTime(c.created_at_ms)}</span>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
