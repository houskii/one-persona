/**
 * Plugins, Scheduler & Webhooks Center (+ Mobile Pairing and scoped API keys).
 *
 * - Plugins & Sources: table from `GET /api/v1/plugins` + `GET /api/v1/sources`
 *   showing role (read/write), health badge and write policy.
 * - Scheduler: list/create/toggle/trigger/delete jobs + run history.
 * - Webhooks: list/add/remove subscriptions (secrets never shown) + deliveries.
 * - Mobile Pairing & API Keys: mint one-time pairing codes, create/revoke keys.
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";

import { api } from "../api/client";
import { fullTime, relativeTime } from "../lib/copy";
import type {
  ApiKeyInfo,
  PluginInfo,
  SchedulerJob,
  SchedulerRunRecord,
  SourceInfo,
  WebhookDelivery,
  WebhookSubscription,
} from "../api/types";
import { ALL_SCOPES } from "../api/types";
import { RefreshIcon } from "./Icons";

export interface ControlCenterViewProps {
  onToast: (message: string) => void;
  refreshTick: number;
}

const HEALTH_TONE: Record<string, string> = { ok: "ok", auth_required: "warn", unimplemented: "muted", error: "danger" };

function healthTone(status: string | undefined): string {
  if (!status) return "muted";
  return HEALTH_TONE[status] ?? (status === "running" || status === "healthy" ? "ok" : "warn");
}

function policyLabel(source: SourceInfo): string {
  const p = source.write_policy;
  if (!p) return "—";
  const mode = p.default ?? "deny";
  const transport = p.transport ? ` · ${p.transport}` : "";
  return `${mode}${transport}${source.write_enabled === false ? " · disabled" : ""}`;
}

export function ControlCenterView({ onToast, refreshTick }: ControlCenterViewProps) {
  // ---- Plugins & sources ----
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [sources, setSources] = useState<SourceInfo[]>([]);
  const [coreError, setCoreError] = useState<string | null>(null);

  // ---- Scheduler ----
  const [jobs, setJobs] = useState<SchedulerJob[]>([]);
  const [history, setHistory] = useState<SchedulerRunRecord[]>([]);
  const [jobName, setJobName] = useState("");
  const [jobKind, setJobKind] = useState<"interval" | "cron">("interval");
  const [jobInterval, setJobInterval] = useState("60");
  const [jobCron, setJobCron] = useState("*/5 * * * *");
  const [jobAction, setJobAction] = useState("curator_flush");
  const [jobError, setJobError] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);

  // ---- Webhooks ----
  const [webhooks, setWebhooks] = useState<WebhookSubscription[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [whUrl, setWhUrl] = useState("");
  const [whEvents, setWhEvents] = useState("message.created");
  const [whError, setWhError] = useState<string | null>(null);

  // ---- Pairing & keys ----
  const [pairing, setPairing] = useState<{ pairing_code: string; expires_at_ms: number } | null>(null);
  const [keys, setKeys] = useState<ApiKeyInfo[]>([]);
  const [keyName, setKeyName] = useState("");
  const [keyScopes, setKeyScopes] = useState<string[]>(["context:read", "memory:read", "action:propose"]);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  const loadCore = useCallback(async () => {
    setCoreError(null);
    try {
      const [p, s] = await Promise.all([api.plugins(), api.sources()]);
      setPlugins(p.items ?? []);
      setSources(s.items ?? []);
    } catch (err) {
      setCoreError(err instanceof Error ? err.message : "Failed to load plugins");
    }
  }, []);

  const loadScheduler = useCallback(async () => {
    try {
      const [j, h] = await Promise.all([api.schedulerJobs(), api.schedulerHistory()]);
      setJobs(j.items ?? []);
      setHistory(h.items ?? []);
      setJobError(null);
    } catch (err) {
      setJobError(err instanceof Error ? err.message : "Failed to load scheduler");
    }
  }, []);

  const loadWebhooks = useCallback(async () => {
    try {
      const [w, d] = await Promise.all([api.webhooks(), api.webhookDeliveries()]);
      setWebhooks(w.items ?? []);
      setDeliveries(d.items ?? []);
      setWhError(null);
    } catch (err) {
      setWhError(err instanceof Error ? err.message : "Failed to load webhooks");
    }
  }, []);

  const loadKeys = useCallback(async () => {
    try {
      const k = await api.apiKeys();
      setKeys(k.items ?? []);
      setAuthError(null);
    } catch (err) {
      // The key list requires action:policy; surface quietly in the card.
      setKeys([]);
      setAuthError(err instanceof Error ? err.message : "Failed to load API keys");
    }
  }, []);

  useEffect(() => {
    void loadCore();
    void loadScheduler();
    void loadWebhooks();
    void loadKeys();
  }, [loadCore, loadScheduler, loadWebhooks, loadKeys, refreshTick]);

  // ---- Scheduler actions ----
  const createJob = async (e: FormEvent) => {
    e.preventDefault();
    setJobError(null);
    try {
      const schedule =
        jobKind === "interval" ? { intervalMs: Math.max(1, Number(jobInterval) || 60) * 1000 } : { cron: jobCron.trim() };
      if (jobKind === "cron" && !schedule.cron) throw new Error("Cron expression is required");
      await api.createJob({
        ...(jobName.trim() ? { name: jobName.trim() } : {}),
        schedule,
        action: jobAction,
      });
      setJobName("");
      onToast("Scheduled job created.");
      await loadScheduler();
    } catch (err) {
      setJobError(err instanceof Error ? err.message : "Failed to create job");
    }
  };

  const toggleJob = async (job: SchedulerJob) => {
    setBusyJobId(job.id);
    try {
      await api.updateJob(job.id, { enabled: !(job.enabled !== false) });
      await loadScheduler();
    } catch (err) {
      setJobError(err instanceof Error ? err.message : "Failed to update job");
    } finally {
      setBusyJobId(null);
    }
  };

  const triggerJob = async (job: SchedulerJob) => {
    setBusyJobId(job.id);
    try {
      await api.triggerJob(job.id);
      onToast(`Triggered ${job.name ?? job.id}.`);
      await loadScheduler();
    } catch (err) {
      setJobError(err instanceof Error ? err.message : "Failed to trigger job");
    } finally {
      setBusyJobId(null);
    }
  };

  const deleteJob = async (job: SchedulerJob) => {
    setBusyJobId(job.id);
    try {
      await api.deleteJob(job.id);
      onToast("Job deleted.");
      await loadScheduler();
    } catch (err) {
      setJobError(err instanceof Error ? err.message : "Failed to delete job");
    } finally {
      setBusyJobId(null);
    }
  };

  // ---- Webhook actions ----
  const addWebhook = async (e: FormEvent) => {
    e.preventDefault();
    setWhError(null);
    try {
      const url = whUrl.trim();
      if (!url) throw new Error("Webhook URL is required");
      const eventTypes = whEvents
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.createWebhook({ url, ...(eventTypes.length ? { eventTypes } : {}) });
      setWhUrl("");
      onToast("Webhook subscription added.");
      await loadWebhooks();
    } catch (err) {
      setWhError(err instanceof Error ? err.message : "Failed to add webhook");
    }
  };

  const removeWebhook = async (id: string) => {
    try {
      await api.deleteWebhook(id);
      await loadWebhooks();
    } catch (err) {
      setWhError(err instanceof Error ? err.message : "Failed to remove webhook");
    }
  };

  // ---- Pairing & keys actions ----
  const mintPairing = async () => {
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res = await api.createPairingCode({ label: "web workbench mobile pairing" });
      setPairing({ pairing_code: res.pairing_code, expires_at_ms: res.expires_at_ms });
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Failed to create pairing code");
    } finally {
      setAuthLoading(false);
    }
  };

  const createKey = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      if (!keyName.trim()) throw new Error("Key name is required");
      if (keyScopes.length === 0) throw new Error("Select at least one scope");
      const res = await api.createApiKey({ name: keyName.trim(), scopes: keyScopes });
      setNewKey(res.key);
      setKeyName("");
      await loadKeys();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Failed to create API key");
    }
  };

  const revokeKey = async (id: string) => {
    try {
      await api.revokeApiKey(id);
      await loadKeys();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Failed to revoke key");
    }
  };

  const toggleScope = (scope: string) => {
    setKeyScopes((cur) => (cur.includes(scope) ? cur.filter((s) => s !== scope) : [...cur, scope]));
  };

  return (
    <div className="wb-view-scroll" data-testid="control-center">
      <div className="wb-view-head">
        <div>
          <h1>Plugins &amp; Schedules</h1>
          <div className="sub">Sources, plugin health, scheduled jobs, webhooks, mobile pairing and scoped API keys.</div>
        </div>
        <div className="wb-graph-toolbar">
          <button
            type="button"
            className="wb-btn sm"
            onClick={() => {
              void loadCore();
              void loadScheduler();
              void loadWebhooks();
              void loadKeys();
            }}
          >
            <RefreshIcon size={13} /> Refresh all
          </button>
        </div>
      </div>

      <div className="wb-control-grid">
        {/* ---------------- Plugins & sources ---------------- */}
        <section className="wb-control-card wide" aria-labelledby="cc-plugins">
          <h2 id="cc-plugins">
            Plugins &amp; Sources <span className="wb-tag">{plugins.length} plugins · {sources.length} sources</span>
          </h2>
          {coreError ? <div className="wb-login-error" role="alert">{coreError}</div> : null}
          <div className="wb-table-wrap">
            <table className="wb-table" data-testid="plugins-table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Read driver</th>
                  <th>Write driver</th>
                  <th>Write policy</th>
                  <th>Health</th>
                  <th>Role</th>
                </tr>
              </thead>
              <tbody>
                {sources.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ color: "var(--ink-3)" }}>
                      No sources bound.
                    </td>
                  </tr>
                ) : (
                  sources.map((s) => {
                    const related = plugins.find(
                      (p) => p.manifest?.source_id === s.source_id || p.id === s.read_driver || p.id === s.write_driver,
                    );
                    const status = related?.health?.status ?? related?.state ?? "unknown";
                    const role = related?.manifest?.role ?? (s.write_enabled ? "hybrid" : "read");
                    return (
                      <tr key={s.source_id} data-testid={`source-row-${s.source_id}`}>
                        <td>
                          <b>{s.source_id}</b>
                        </td>
                        <td>
                          <code>{s.read_driver ?? "—"}</code>
                        </td>
                        <td>
                          <code>{s.write_driver ?? "—"}</code>
                        </td>
                        <td>
                          <span className="wb-tag">{policyLabel(s)}</span>
                        </td>
                        <td>
                          <span className={`wb-tag ${healthTone(status)}`} data-health={status}>
                            {status}
                          </span>
                        </td>
                        <td>
                          <span className="wb-tag signal">{String(role)}</span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {plugins.length > 0 ? (
            <div className="wb-table-wrap">
              <table className="wb-table" data-testid="plugin-health-table">
                <thead>
                  <tr>
                    <th>Plugin</th>
                    <th>Role</th>
                    <th>Running</th>
                    <th>Health</th>
                  </tr>
                </thead>
                <tbody>
                  {plugins.map((p) => (
                    <tr key={p.id}>
                      <td>
                        <b>{p.manifest?.name ?? p.id}</b> <code>{p.id}</code>
                      </td>
                      <td>
                        <span className="wb-tag">{p.manifest?.role ?? "—"}</span>
                      </td>
                      <td>{p.running ? "yes" : "no"}</td>
                      <td>
                        <span className={`wb-tag ${healthTone(p.health?.status ?? p.state)}`}>
                          {p.health?.status ?? p.state ?? "unknown"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>

        {/* ---------------- Scheduler ---------------- */}
        <section className="wb-control-card wide" aria-labelledby="cc-scheduler">
          <h2 id="cc-scheduler">
            Scheduler <span className="wb-tag">{jobs.length} jobs</span>
          </h2>
          {jobError ? <div className="wb-login-error" role="alert">{jobError}</div> : null}
          <form className="wb-form-row" onSubmit={createJob} data-testid="job-form">
            <label className="wb-field">
              <span>Name</span>
              <input className="wb-input" value={jobName} onChange={(e) => setJobName(e.target.value)} placeholder="Curator flush (5m)" />
            </label>
            <label className="wb-field" style={{ flex: "0 1 110px" }}>
              <span>Kind</span>
              <select className="wb-select" value={jobKind} onChange={(e) => setJobKind(e.target.value as "interval" | "cron")}>
                <option value="interval">Interval</option>
                <option value="cron">Cron</option>
              </select>
            </label>
            {jobKind === "interval" ? (
              <label className="wb-field" style={{ flex: "0 1 130px" }}>
                <span>Interval (seconds)</span>
                <input className="wb-input" type="number" min={1} value={jobInterval} onChange={(e) => setJobInterval(e.target.value)} />
              </label>
            ) : (
              <label className="wb-field" style={{ flex: "0 1 160px" }}>
                <span>Cron</span>
                <input className="wb-input" value={jobCron} onChange={(e) => setJobCron(e.target.value)} placeholder="*/5 * * * *" />
              </label>
            )}
            <label className="wb-field" style={{ flex: "0 1 170px" }}>
              <span>Action</span>
              <select className="wb-select" value={jobAction} onChange={(e) => setJobAction(e.target.value)}>
                <option value="curator_flush">curator_flush</option>
                <option value="curator_analyze">curator_analyze</option>
                <option value="webhook_retry">webhook_retry</option>
                <option value="auto_reply_run">auto_reply_run</option>
              </select>
            </label>
            <button type="submit" className="wb-btn primary" data-testid="job-create">
              Add job
            </button>
          </form>
          <div className="wb-table-wrap">
            <table className="wb-table" data-testid="jobs-table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Schedule</th>
                  <th>Action</th>
                  <th>Enabled</th>
                  <th>Next / Last run</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {jobs.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ color: "var(--ink-3)" }}>
                      No scheduled jobs.
                    </td>
                  </tr>
                ) : (
                  jobs.map((job) => (
                    <tr key={job.id} data-testid={`job-row-${job.id}`}>
                      <td>
                        <b>{job.name ?? job.id}</b>
                        <div>
                          <code>{job.id}</code>
                        </div>
                      </td>
                      <td>
                        {job.schedule?.cron ? (
                          <code>{job.schedule.cron}</code>
                        ) : (
                          <span>{Math.round((job.schedule?.intervalMs ?? 0) / 1000)}s</span>
                        )}
                      </td>
                      <td>
                        <span className="wb-tag signal">{job.action ?? "—"}</span>
                      </td>
                      <td>
                        <span className={`wb-tag ${job.enabled !== false ? "ok" : "muted"}`}>{job.enabled !== false ? "on" : "off"}</span>
                      </td>
                      <td>
                        {job.nextRunAtMs ? relativeTime(job.nextRunAtMs) : "—"}
                        {job.lastRunAtMs ? ` / ${relativeTime(job.lastRunAtMs)}` : ""}
                      </td>
                      <td>
                        <span className="wb-table-actions">
                          <button type="button" className="wb-btn sm" onClick={() => void toggleJob(job)} disabled={busyJobId === job.id}>
                            {job.enabled !== false ? "Disable" : "Enable"}
                          </button>
                          <button type="button" className="wb-btn sm" onClick={() => void triggerJob(job)} disabled={busyJobId === job.id}>
                            Trigger
                          </button>
                          <button type="button" className="wb-btn sm danger" onClick={() => void deleteJob(job)} disabled={busyJobId === job.id}>
                            Delete
                          </button>
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <details className="wb-memory-item">
            <summary style={{ cursor: "pointer", fontWeight: 650, color: "var(--ink)" }}>
              Run history ({history.length})
            </summary>
            <div className="wb-table-wrap" style={{ marginTop: 8 }}>
              <table className="wb-table" data-testid="history-table">
                <thead>
                  <tr>
                    <th>Job</th>
                    <th>Status</th>
                    <th>Started</th>
                    <th>Finished</th>
                  </tr>
                </thead>
                <tbody>
                  {history.slice(-20).reverse().map((h, i) => (
                    <tr key={i}>
                      <td>
                        <code>{String(h.jobId ?? h.job_id ?? "—")}</code>
                      </td>
                      <td>
                        <span className={`wb-tag ${h.status === "ok" || h.status === "success" ? "ok" : h.status === "error" || h.status === "failed" ? "danger" : ""}`}>
                          {String(h.status ?? "—")}
                        </span>
                      </td>
                      <td>{fullTime(h.startedAtMs)}</td>
                      <td>{fullTime(h.finishedAtMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>

        {/* ---------------- Webhooks ---------------- */}
        <section className="wb-control-card" aria-labelledby="cc-webhooks">
          <h2 id="cc-webhooks">
            Webhooks <span className="wb-tag">{webhooks.length} subscriptions</span>
          </h2>
          {whError ? <div className="wb-login-error" role="alert">{whError}</div> : null}
          <form className="wb-form-row" onSubmit={addWebhook} data-testid="webhook-form">
            <label className="wb-field" style={{ flex: "1 1 180px" }}>
              <span>URL</span>
              <input className="wb-input" value={whUrl} onChange={(e) => setWhUrl(e.target.value)} placeholder="https://example.com/hook" />
            </label>
            <label className="wb-field" style={{ flex: "1 1 140px" }}>
              <span>Event types (comma separated)</span>
              <input className="wb-input" value={whEvents} onChange={(e) => setWhEvents(e.target.value)} />
            </label>
            <button type="submit" className="wb-btn primary" data-testid="webhook-add">
              Add
            </button>
          </form>
          <div className="wb-inline-list" data-testid="webhook-list">
            {webhooks.length === 0 ? (
              <div className="wb-empty" style={{ padding: "8px 0" }}>
                No webhook subscriptions.
              </div>
            ) : (
              webhooks.map((w) => (
                <div key={w.id} className="wb-memory-item" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{w.url}</strong>
                    <span style={{ display: "block", fontSize: 11, color: "var(--ink-3)" }}>
                      {(w.eventTypes ?? []).join(", ") || "all events"} · {w.enabled !== false ? "enabled" : "disabled"}
                    </span>
                  </div>
                  <button type="button" className="wb-btn sm danger" onClick={() => void removeWebhook(w.id)} data-testid={`webhook-remove-${w.id}`}>
                    Remove
                  </button>
                </div>
              ))
            )}
          </div>
          <details className="wb-memory-item">
            <summary style={{ cursor: "pointer", fontWeight: 650, color: "var(--ink)" }}>
              Recent deliveries ({deliveries.length})
            </summary>
            <div className="wb-table-wrap" style={{ marginTop: 8 }}>
              <table className="wb-table" data-testid="deliveries-table">
                <thead>
                  <tr>
                    <th>Subscription</th>
                    <th>Event</th>
                    <th>Status</th>
                    <th>Attempts</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.slice(-20).reverse().map((d, i) => (
                    <tr key={d.id ?? i}>
                      <td>
                        <code>{String(d.subscriptionId ?? d.subscription_id ?? "—")}</code>
                      </td>
                      <td>{String(d.eventType ?? d.event_type ?? "—")}</td>
                      <td>
                        <span className={`wb-tag ${d.status === "delivered" || d.status === "ok" ? "ok" : d.status === "failed" ? "danger" : ""}`}>
                          {String(d.status ?? d.responseStatus ?? "—")}
                        </span>
                      </td>
                      <td>{String(d.attempts ?? "—")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </section>

        {/* ---------------- Mobile pairing & API keys ---------------- */}
        <section className="wb-control-card" aria-labelledby="cc-auth">
          <h2 id="cc-auth">Mobile Pairing &amp; API Keys</h2>
          {authError ? <div className="wb-login-error" role="alert">{authError}</div> : null}

          <div className="wb-card" style={{ padding: "11px 12px" }}>
            <div className="wb-card-title">Mobile pairing</div>
            <div style={{ fontSize: 11.5, color: "var(--ink-3)", lineHeight: 1.5 }}>
              Mint a one-time pairing code for the mobile app. The code expires quickly and is single-use.
            </div>
            <button type="button" className="wb-btn primary" onClick={() => void mintPairing()} disabled={authLoading} data-testid="mint-pairing">
              {authLoading ? "Minting…" : "Generate pairing code"}
            </button>
            {pairing ? (
              <>
                <div className="wb-pair-code" data-testid="pairing-code">
                  {pairing.pairing_code}
                </div>
                <div style={{ fontSize: 11, color: "var(--ink-3)", textAlign: "center" }}>
                  Expires {relativeTime(pairing.expires_at_ms).replace(" ago", " from now")}
                </div>
              </>
            ) : null}
          </div>

          <div className="wb-card" style={{ padding: "11px 12px" }}>
            <div className="wb-card-title">Scoped API keys</div>
            <form className="wb-form-row" onSubmit={createKey} data-testid="key-form">
              <label className="wb-field" style={{ flex: "1 1 160px" }}>
                <span>Name</span>
                <input className="wb-input" value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="headless-reader" />
              </label>
              <button type="submit" className="wb-btn primary" data-testid="create-key">
                Create key
              </button>
            </form>
            <div className="wb-scope-checks">
              {ALL_SCOPES.map((s) => (
                <label key={s}>
                  <input type="checkbox" checked={keyScopes.includes(s)} onChange={() => toggleScope(s)} />
                  {s}
                </label>
              ))}
            </div>
            {newKey ? (
              <div>
                <div style={{ fontSize: 11.5, color: "var(--warn)", fontWeight: 650, marginBottom: 4 }}>
                  Copy this key now — it is shown only once.
                </div>
                <div className="wb-secret-once" data-testid="new-api-key">
                  {newKey}
                </div>
              </div>
            ) : null}
            <div className="wb-inline-list" data-testid="keys-list">
              {keys.map((k) => (
                <div key={k.id} className="wb-memory-item" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <strong>
                      {k.name} {k.revoked_at_ms ? <span className="wb-tag muted">revoked</span> : null}
                    </strong>
                    <span style={{ display: "block", fontSize: 11, color: "var(--ink-3)" }}>
                      <code>{k.prefix ?? k.id}</code> · {k.scopes.join(", ")}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="wb-btn sm danger"
                    onClick={() => void revokeKey(k.id)}
                    disabled={!!k.revoked_at_ms}
                    data-testid={`revoke-key-${k.id}`}
                  >
                    Revoke
                  </button>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
