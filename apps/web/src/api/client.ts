/**
 * Typed fetch client for the L2 interaction gateway.
 *
 * - Every request sends `credentials: "include"` (HttpOnly session cookie).
 * - Every MUTATING request (POST / PATCH / DELETE) attaches
 *   `X-CSRF-Token: <in-memory csrf token>`.
 * - Tokens are never placed in a URL query string.
 */
import { getCsrfToken } from "./session";
import type {
  ActionResult,
  AgentChatSendInput,
  AgentChatSendResponse,
  AgentChatSession,
  AgentRunResult,
  AmaConfig,
  AmaHarnessInfo,
  AmaRunRecord,
  AmaRule,
  AnalysisRecord,
  ApiKeyInfo,
  ApprovalRecord,
  BackfillJob,
  BackfillStatusResponse,
  ContextItem,
  Conversation,
  CustomAnalysisRecord,
  Envelope,
  GraphNode,
  HealthResponse,
  Message,
  MrReviewResult,
  Page,
  PluginInfo,
  RunCustomAnalysisInput,
  SchedulerJob,
  SchedulerRunRecord,
  SessionInfo,
  SourceInfo,
  StartBackfillInput,
  TopicGraph,
  WebhookDelivery,
  WebhookSubscription,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  /** Override fetch for tests. */
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Low-level authenticated JSON request returning the unwrapped `data`. */
export async function apiRequest<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = (opts.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { Accept: "application/json" };
  const doFetch = opts.fetchImpl ?? fetch;
  const init: RequestInit = {
    method,
    credentials: "include",
    headers,
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  if (MUTATING.has(method)) {
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  let res: Response;
  try {
    res = await doFetch(path, init);
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new ApiError(0, "network_error", "Unable to reach the gateway");
  }
  let envelope: Envelope<T> | null = null;
  const text = await res.text();
  if (text) {
    try {
      envelope = JSON.parse(text) as Envelope<T>;
    } catch {
      envelope = null;
    }
  }
  if (!res.ok) {
    const err = envelope?.error;
    throw new ApiError(res.status, err?.code ?? "http_error", err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  if (!envelope || envelope.ok !== true) {
    const err = envelope?.error;
    throw new ApiError(res.status, err?.code ?? "invalid_response", err?.message ?? "Malformed gateway response");
  }
  return envelope.data as T;
}

/** Extract a paged list from the gateway's `{ data: { items, has_more }, meta.next_cursor }` envelope. */
async function apiPage<T>(path: string, opts: RequestOptions = {}): Promise<Page<T>> {
  const method = (opts.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { Accept: "application/json" };
  const doFetch = opts.fetchImpl ?? fetch;
  const init: RequestInit = {
    method,
    credentials: "include",
    headers,
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  if (MUTATING.has(method)) {
    const csrf = getCsrfToken();
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  let res: Response;
  try {
    res = await doFetch(path, init);
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new ApiError(0, "network_error", "Unable to reach the gateway");
  }
  const text = await res.text();
  let envelope: Envelope<{ items?: T[]; has_more?: boolean }> | null = null;
  if (text) {
    try {
      envelope = JSON.parse(text) as Envelope<{ items?: T[]; has_more?: boolean }>;
    } catch {
      envelope = null;
    }
  }
  if (!res.ok || !envelope || envelope.ok !== true) {
    const err = envelope?.error;
    throw new ApiError(
      res.status,
      err?.code ?? (res.ok ? "invalid_response" : "http_error"),
      err?.message ?? (res.ok ? "Malformed gateway response" : `HTTP ${res.status}`),
      err?.details,
    );
  }
  const data = envelope.data ?? {};
  return {
    items: Array.isArray(data.items) ? data.items : [],
    has_more: data.has_more === true,
    next_cursor: envelope.meta?.next_cursor ?? null,
  };
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

// The top bar, conversation list and intelligence panel frequently request
// the same page in the same tick. Share only active requests in this session.
const rosterReads = new Map<string, Promise<Page<Conversation>>>();
function loadRoster(params: {source_id?: string; query?: string; kind?: string; cursor?: string; limit?: number} = {}) {
  const path = "/api/v1/conversations" + qs(params);
  const key = JSON.stringify([getCsrfToken(),path]);
  const active = rosterReads.get(key);
  if (active) return active;
  const request = apiPage<Conversation>(path).finally(() => rosterReads.delete(key));
  rosterReads.set(key, request);
  return request;
}

export const api = {
  // ---- Auth -----------------------------------------------------------
  session: () => apiRequest<SessionInfo>("/api/v1/auth/session"),
  loginWithPasscode: (passcode: string) =>
    apiRequest<{ csrf_token: string; expires_at_ms: number; scopes: SessionInfo["scopes"] }>(
      "/api/v1/auth/web/login",
      { method: "POST", body: { passcode } },
    ),
  loginWithPairingCode: (pairing_code: string) =>
    apiRequest<{ csrf_token: string; expires_at_ms: number; scopes: SessionInfo["scopes"] }>(
      "/api/v1/auth/web/login",
      { method: "POST", body: { pairing_code } },
    ),
  logout: () => apiRequest<{ logged_out: boolean }>("/api/v1/auth/web/logout", { method: "POST" }),

  // ---- Health ---------------------------------------------------------
  health: () => apiRequest<HealthResponse>("/api/v1/health"),

  // ---- Context read ---------------------------------------------------
  sources: () => apiRequest<{ items: SourceInfo[] }>("/api/v1/sources"),
  plugins: () => apiRequest<{ items: PluginInfo[] }>("/api/v1/plugins"),
  conversations: loadRoster,
  messages: (
    urn: string,
    params: { source_id?: string; before_cursor?: string; after_cursor?: string; limit?: number } = {},
  ) => apiPage<Message>(`/api/v1/conversations/${encodeURIComponent(urn)}/messages${qs(params)}`),
  graph: (scope: Record<string, string | number | undefined> = {}, agent?: string) =>
    apiRequest<TopicGraph & { nodes: GraphNode[] }>(`/api/v1/graph${agent ? "/analyze" : ""}${qs(scope)}`,
      agent ? { method: "POST", body: { agent } } : {}),

  // ---- Memory ---------------------------------------------------------
  memories: (params: { order?: string; since_ms?: number; until_ms?: number; parent_urn?: string; query?: string; kinds?: string; cursor?: string; limit?: number } = {}) =>
    apiPage<ContextItem>(`/api/v1/memories${qs(params)}`),
  createMemory: (item: Partial<ContextItem>) =>
    apiRequest<{ urn: string; stored: boolean }>("/api/v1/memories", { method: "POST", body: { item } }),

  // ---- Approvals / actions --------------------------------------------
  approvals: (state?: string) => apiRequest<{ items: ApprovalRecord[] }>(`/api/v1/approvals${qs({ state })}`),
  approval: (id: string) => apiRequest<ApprovalRecord>(`/api/v1/approvals/${encodeURIComponent(id)}`),
  approve: (id: string) =>
    apiRequest<ActionResult>(`/api/v1/approvals/${encodeURIComponent(id)}/approve`, { method: "POST", body: {} }),
  reject: (id: string) =>
    apiRequest<ActionResult>(`/api/v1/approvals/${encodeURIComponent(id)}/reject`, { method: "POST", body: {} }),
  requestAction: (input: {
    source_id: string;
    action: string;
    args: Record<string, unknown>;
    idempotency_key: string;
    requested_by?: string;
    approval_id?: string;
  }) => apiRequest<ActionResult>("/api/v1/actions/request", { method: "POST", body: input }),

  // ---- Curator / scheduler --------------------------------------------
  curatorFlush: () => apiRequest<{ summary: unknown }>("/api/v1/curator/flush", { method: "POST", body: {} }),
  schedulerJobs: () => apiRequest<{ items: SchedulerJob[] }>("/api/v1/scheduler/jobs"),
  createJob: (input: { name?: string; schedule: { intervalMs?: number; cron?: string }; action: string; params?: Record<string, unknown>; enabled?: boolean }) =>
    apiRequest<SchedulerJob>("/api/v1/scheduler/jobs", { method: "POST", body: input }),
  updateJob: (id: string, patch: Partial<{ name: string; schedule: { intervalMs?: number; cron?: string }; enabled: boolean; action: string; params: Record<string, unknown> }>) =>
    apiRequest<SchedulerJob>(`/api/v1/scheduler/jobs/${encodeURIComponent(id)}`, { method: "PATCH", body: patch }),
  deleteJob: (id: string) =>
    apiRequest<{ id: string; removed: boolean }>(`/api/v1/scheduler/jobs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  triggerJob: (id: string) =>
    apiRequest<SchedulerRunRecord>(`/api/v1/scheduler/jobs/${encodeURIComponent(id)}/trigger`, { method: "POST", body: {} }),
  schedulerHistory: (jobId?: string) =>
    apiRequest<{ items: SchedulerRunRecord[] }>(`/api/v1/scheduler/history${qs({ job_id: jobId })}`),

  // ---- Analyses (historical backfill + custom analysis) ----------------
  backfillStatus: (conversationUrn?: string) =>
    apiRequest<BackfillStatusResponse>(`/api/v1/analyses/backfill${qs({ conversation_urn: conversationUrn })}`),
  startBackfill: (input: StartBackfillInput) =>
    apiRequest<BackfillJob>("/api/v1/analyses/backfill", { method: "POST", body: input }),
  cancelBackfill: (jobId: string) =>
    apiRequest<{ id: string; cancelled: boolean; job?: BackfillJob }>(
      `/api/v1/analyses/backfill/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST", body: {} },
    ),
  analyses: (params: { conversation_urn?: string; limit?: number } = {}) =>
    apiRequest<{ items: AnalysisRecord[] }>(`/api/v1/analyses${qs(params)}`),
  analysis: (id: string) => apiRequest<AnalysisRecord>(`/api/v1/analyses/${encodeURIComponent(id)}`),
  deleteAnalysis: (id: string) =>
    apiRequest<{ id: string; removed: boolean }>(`/api/v1/analyses/${encodeURIComponent(id)}`, { method: "DELETE" }),
  mergeAnalyses: (input: { conversation_urn: string; analysis_ids?: string[]; day?: string }) =>
    apiRequest<AnalysisRecord>("/api/v1/analyses/merge", { method: "POST", body: input }),
  customAnalyses: (params: { conversation_urn?: string; limit?: number } = {}) =>
    apiRequest<{ items: CustomAnalysisRecord[] }>(`/api/v1/analyses/custom${qs(params)}`),
  runCustomAnalysis: (input: RunCustomAnalysisInput) =>
    apiRequest<CustomAnalysisRecord>("/api/v1/analyses/custom", { method: "POST", body: input }),
  deleteCustomAnalysis: (id: string) =>
    apiRequest<{ id: string; removed: boolean }>(`/api/v1/analyses/custom/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // ---- Webhooks -------------------------------------------------------
  webhooks: () => apiRequest<{ items: WebhookSubscription[] }>("/api/v1/webhooks"),
  createWebhook: (input: { url: string; eventTypes?: string[]; sourceIds?: string[]; enabled?: boolean }) =>
    apiRequest<WebhookSubscription>("/api/v1/webhooks", { method: "POST", body: input }),
  deleteWebhook: (id: string) =>
    apiRequest<{ id: string; removed: boolean }>(`/api/v1/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  webhookDeliveries: (subscriptionId?: string) =>
    apiRequest<{ items: WebhookDelivery[] }>(`/api/v1/webhooks/deliveries${qs({ subscription_id: subscriptionId })}`),

  // ---- Agents ---------------------------------------------------------
  agents: () => apiRequest<{ items: Array<Record<string, unknown>>; runs?: Array<Record<string, unknown>> }>("/api/v1/agents"),
  runAgent: (input: { agent?: string; prompt: string; system?: string; timeout_ms?: number }) =>
    apiRequest<AgentRunResult>("/api/v1/agents/run", { method: "POST", body: input }),

  // ---- AMA Q&A + MR review (Phase 6C) ----------------------------------
  amaConfig: () => apiRequest<AmaConfig>("/api/v1/ama/config"),
  updateAmaConfig: (patch: Partial<{ enabled: boolean; reply_limit: number; rules: AmaRule[] }>) =>
    apiRequest<AmaConfig>("/api/v1/ama/config", { method: "PATCH", body: patch }),
  amaHarnesses: (refresh?: boolean) =>
    apiRequest<{ items: AmaHarnessInfo[] }>(`/api/v1/ama/harnesses${qs({ refresh: refresh ? "true" : undefined })}`),
  amaRuns: (limit?: number) => apiRequest<{ items: AmaRunRecord[] }>(`/api/v1/ama/runs${qs({ limit })}`),
  amaRun: (id: string) => apiRequest<AmaRunRecord>(`/api/v1/ama/runs/${encodeURIComponent(id)}`),
  stopAmaRun: (id: string) =>
    apiRequest<{ id: string; stopped: boolean; run?: AmaRunRecord }>(`/api/v1/ama/runs/${encodeURIComponent(id)}/stop`, {
      method: "POST",
      body: {},
    }),
  mrPreview: (input: { query: string; quote?: string }) =>
    apiRequest<MrReviewResult>("/api/v1/ama/mr/preview", { method: "POST", body: { ...input, preview: true } }),
  mrRun: (input: { query: string; quote?: string; kind?: "mr_status" | "mr_approve"; preview?: boolean; confirm?: boolean }) =>
    apiRequest<MrReviewResult>("/api/v1/ama/mr/run", { method: "POST", body: input }),

  // ---- Agent Chat sessions (Phase 6C) ----------------------------------
  agentChatSessions: (params: { conversation_urn?: string; limit?: number } = {}, signal?: AbortSignal) =>
    apiRequest<{ items: AgentChatSession[] }>(`/api/v1/agent-chat/sessions${qs(params)}`, { ...(signal ? { signal } : {}) }),
  agentChatSession: (id: string, signal?: AbortSignal) =>
    apiRequest<AgentChatSession>(`/api/v1/agent-chat/sessions/${encodeURIComponent(id)}`, { ...(signal ? { signal } : {}) }),
  agentChatSend: (input: AgentChatSendInput, signal?: AbortSignal) =>
    apiRequest<AgentChatSendResponse>("/api/v1/agent-chat/send", { method: "POST", body: input, ...(signal ? { signal } : {}) }),
  deleteAgentChatSession: (id: string, signal?: AbortSignal) =>
    apiRequest<{ id: string; removed: boolean }>(`/api/v1/agent-chat/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
      ...(signal ? { signal } : {}),
    }),

  // ---- Mobile pairing & API keys --------------------------------------
  createPairingCode: (input: { label?: string; scopes?: string[] } = {}) =>
    apiRequest<{ pair_id: string; pairing_code: string; expires_at_ms: number; scopes: string[] }>(
      "/api/v1/auth/pair/create",
      { method: "POST", body: input },
    ),
  apiKeys: () => apiRequest<{ items: ApiKeyInfo[] }>("/api/v1/auth/keys"),
  createApiKey: (input: { name: string; scopes: string[] }) =>
    apiRequest<{ id: string; name: string; key: string; prefix?: string; scopes: string[] }>("/api/v1/auth/keys", {
      method: "POST",
      body: input,
    }),
  revokeApiKey: (id: string) =>
    apiRequest<{ id: string; revoked: boolean }>(`/api/v1/auth/keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
};
