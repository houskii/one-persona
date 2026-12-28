/**
 * Wire types for the L2 interaction gateway (`/api/v1/*`).
 *
 * These mirror `@one-persona/protocol` schemas. We keep small local structural
 * types for the extra shapes the gateway synthesizes (plugins, sources,
 * scheduler jobs, webhooks, agent runs) so the UI stays loose on forward-
 * compatible fields.
 */

export interface Envelope<T> {
  ok: boolean;
  data?: T;
  meta?: { next_cursor?: string | null; server_ts_ms?: number };
  error?: { code: string; message: string; details?: Record<string, unknown> };
}

export type TokenScope =
  | "context:read"
  | "memory:read"
  | "memory:write"
  | "action:propose"
  | "action:approve"
  | "action:policy";

export const ALL_SCOPES: readonly TokenScope[] = [
  "context:read",
  "memory:read",
  "memory:write",
  "action:propose",
  "action:approve",
  "action:policy",
] as const;

export interface SessionInfo {
  client_type: "web" | "mobile" | "api_key" | string;
  scopes: TokenScope[];
  expires_at_ms?: number;
  session_id?: string;
  device_id?: string;
  key_id?: string;
  /** Mirror of the session-bound CSRF token (web only). Kept in memory only. */
  csrf_token?: string;
}

export interface ConversationCapabilities {
  can_read: boolean;
  can_write: boolean;
  write_mode: "none" | "confirm" | "whitelist";
}

export interface Conversation {
  urn: string;
  source_id: string;
  native_id: string;
  title: string;
  kind: "dm" | "group" | "channel" | "bot" | "thread" | string;
  updated_at_ms: number;
  unread_count: number;
  muted: boolean;
  pinned: boolean;
  last_message_preview?: string;
  capabilities: ConversationCapabilities;
  ext?: Record<string, Record<string, unknown>>;
}

export interface ActorRef {
  id: string;
  name: string;
  alias?: string;
  avatar_ref?: string;
  is_bot?: boolean;
}

export interface AttachmentRef {
  id: string;
  kind: "image" | "file" | "audio" | "video" | "sticker" | "other" | string;
  /** Canonical media URN (`op://<source>/media/<bucket>/<key>`) for `/api/v1/media`. */
  urn?: string;
  name?: string;
  mime_type?: string;
  size_bytes?: number;
  width?: number;
  height?: number;
  fetchable: boolean;
}

export interface Message {
  urn: string;
  conversation_urn: string;
  source_id: string;
  native_id: string;
  sender: ActorRef;
  is_mine: boolean;
  timestamp_ms: number;
  content_type: "text" | "rich_text" | "image" | "file" | "audio" | "video" | "card" | "system" | "other" | string;
  text: string;
  reply_to_urn?: string | null;
  thread_urn?: string | null;
  attachments?: AttachmentRef[];
  status: "normal" | "edited" | "recalled" | "deleted" | string;
  ext?: Record<string, Record<string, unknown>>;
}

/** Text run inside a structured interactive card block (`ext.<source>.card`). */
export interface CardRun {
  text: string;
  style?: "bold" | "code" | "tag" | "at" | "link" | "heading" | "muted" | string;
  color?: string;
  url?: string;
}

export interface CardTextBlock {
  type: "text";
  runs: CardRun[];
  note?: boolean;
}

export interface CardTableBlock {
  type: "table";
  header: string[];
  rows: CardRun[][][];
}

export interface CardColumnsBlock {
  type: "columns";
  columns: CardBlock[][];
}

export interface CardButton {
  text: string;
  url: string;
}

export interface CardActionsBlock {
  type: "actions";
  buttons: CardButton[];
}

export interface CardPanelBlock {
  type: "panel";
  title: CardRun[];
  blocks: CardBlock[];
}

export interface CardCodeBlock {
  type: "code";
  text: string;
  language?: string;
}

export interface CardHrBlock {
  type: "hr";
}

export interface CardPlaceholderBlock {
  type: "placeholder";
  text: string;
}

export type CardBlock =
  | CardTextBlock
  | CardTableBlock
  | CardColumnsBlock
  | CardActionsBlock
  | CardPanelBlock
  | CardCodeBlock
  | CardHrBlock
  | CardPlaceholderBlock;

/** Structured card view stored under `ext.<source>.card` for type-13 cards. */
export interface InteractiveCardView {
  label?: string;
  title?: string;
  subtitle?: string;
  template?: string | null;
  tags?: Array<{ text: string; color?: string }>;
  summary?: string;
  blocks?: CardBlock[];
}

export interface Page<T> {
  items: T[];
  has_more?: boolean;
  next_cursor?: string | null;
}

export interface ContextItem {
  urn: string;
  source_id: string;
  kind: string;
  title?: string;
  text: string;
  timestamp_ms: number;
  actors?: ActorRef[];
  parent_urn?: string | null;
  tags?: string[];
  ext?: Record<string, Record<string, unknown>>;
}

export interface ActionPreview {
  action: string;
  summary: string;
  target?: { conversation_urn?: string; title?: string };
  warnings?: string[];
  expires_at_ms?: number;
  ext?: Record<string, unknown>;
}

export interface ApprovalRecord {
  id: string;
  source_id: string;
  action: string;
  args: Record<string, unknown>;
  risk_level: "low" | "medium" | "high" | string;
  transport: "http" | "gui" | "api" | "local" | string;
  state: string;
  idempotency_key: string;
  preview?: ActionPreview;
  requested_by: string;
  created_at_ms: number;
  updated_at_ms: number;
  expires_at_ms?: number;
  driver_ref?: string;
  history?: Array<{ at_ms: number; from: string | null; to: string; actor?: string; reason?: string }>;
  ext?: Record<string, unknown>;
}

export interface ActionResult {
  outcome: "accepted" | "failed" | "approval_required" | "denied" | string;
  approval_id?: string;
  driver_ref?: string;
  state?: string;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  executed_at_ms?: number;
}

export interface GraphNode {
  avatar?: string;
  id: string;
  kind: "person" | "topic" | "conversation" | string;
  label: string;
  sourceId?: string;
  sourceIds: string[];
  conversationUrn?: string;
  actorId?: string;
  weight: number;
  firstSeenMs: number;
  lastSeenMs: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: "participates_in" | "discusses" | "mentions" | string;
  weight: number;
  sourceIds: string[];
  firstSeenMs: number;
  lastSeenMs: number;
}

export interface TopicGraph {
  messageCount?: number;
  agent?: string;
  runId?: string;
  assigned?: number;
  truncated?: boolean;
  casualTopics?: string[];
  version?: number;
  updatedAtMs?: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface SourceInfo {
  source_id: string;
  read_driver?: string;
  write_driver?: string;
  write_enabled?: boolean;
  write_policy?: { default?: string; transport?: string; whitelist_targets?: string[] };
  [k: string]: unknown;
}

export interface PluginInfo {
  id: string;
  manifest: {
    id?: string;
    name?: string;
    role?: string;
    version?: string;
    source_id?: string;
    actions?: Array<{ name: string; risk_level?: string; transport?: string }>;
    [k: string]: unknown;
  };
  running: boolean;
  health: { status?: string; detail?: string; [k: string]: unknown } | null;
  state?: string;
}

export interface SchedulerJob {
  id: string;
  name?: string;
  schedule?: { intervalMs?: number; cron?: string };
  action?: string;
  params?: Record<string, unknown>;
  enabled?: boolean;
  lastRunAtMs?: number;
  nextRunAtMs?: number;
  [k: string]: unknown;
}

export interface SchedulerRunRecord {
  jobId?: string;
  job_id?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
  status?: string;
  result?: unknown;
  error?: string;
  [k: string]: unknown;
}

export interface WebhookSubscription {
  id: string;
  url: string;
  eventTypes?: string[];
  sourceIds?: string[];
  enabled?: boolean;
  createdAtMs?: number;
  [k: string]: unknown;
}

export interface WebhookDelivery {
  id?: string;
  subscriptionId?: string;
  subscription_id?: string;
  eventType?: string;
  event_type?: string;
  status?: string;
  attempts?: number;
  responseStatus?: number;
  response_status?: number;
  error?: string;
  createdAtMs?: number;
  [k: string]: unknown;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  prefix?: string;
  scopes: string[];
  created_at_ms?: number;
  revoked_at_ms?: number;
}

export interface AgentRunResult {
  runId?: string;
  agentId?: string;
  status?: string;
  output?: string;
  text?: string;
  error?: string;
  [k: string]: unknown;
}

/** Minimal shape of a stream frame frame-envelope from `/api/v1/stream`. */
export interface StreamFrame {
  type: "event" | "heartbeat" | "error" | "resync_required" | string;
  topic?: string;
  seq?: number;
  frame_id?: string;
  timestamp_ms?: number;
  payload?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface HealthResponse {
  status: string;
  server_ts_ms?: number;
  last_seq?: number;
  sources?: number;
  plugins?: number;
  plugin_items?: Array<{ id: string; running?: boolean; health?: { status?: string } | null }>;
  active_streams?: number;
}

// ---------------------------------------------------------------------------
// Phase 6B: historical backfill + custom analyses
// ---------------------------------------------------------------------------

export type BackfillJobStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | string;

export interface BackfillJob {
  agent?: string;
  id: string;
  conversation_urn: string;
  source_id: string;
  start_ms: number;
  end_ms: number;
  skip_analyzed: boolean;
  batch_size: number;
  max_messages: number;
  status: BackfillJobStatus;
  fetched: number;
  skipped: number;
  total_messages: number;
  total_batches: number;
  completed_batches: number;
  created_ids: string[];
  truncated: boolean;
  error?: string;
  started_at_ms: number;
  updated_at_ms: number;
  finished_at_ms?: number;
}

export interface BackfillStatusResponse {
  job: BackfillJob | null;
  jobs: BackfillJob[];
}

export type AnalysisKind = "backfill" | "merged" | string;

export interface AnalysisRecord {
  id: string;
  kind: AnalysisKind;
  conversation_urn: string;
  source_id: string;
  day: string;
  message_ids: string[];
  message_count: number;
  summary: string;
  topics: string[];
  created_at_ms: number;
}

export interface CustomAnalysisRecord {
  id: string;
  conversation_urn: string;
  source_id: string;
  instruction: string;
  message_ids: string[];
  message_count: number;
  summary: string;
  suggested_reply?: string;
  created_at_ms: number;
}

export interface StartBackfillInput {
  agent?: string;
  conversation_urn: string;
  source_id?: string;
  start_ms: number;
  end_ms?: number;
  skip_analyzed?: boolean;
  batch_size?: number;
  max_messages?: number;
}

export interface RunCustomAnalysisInput {
  agent?: string;
  conversation_urn: string;
  source_id?: string;
  instruction: string;
  count?: number;
  message_ids?: string[];
  want_reply?: boolean;
}

// ---------------------------------------------------------------------------
// Phase 6C: AMA Q&A engine, MR review adapter & multi-turn Agent Chat
// ---------------------------------------------------------------------------

export type AmaRuleMode = "reply" | "mr_status" | "mr_approve";

export interface AmaRule {
  steps?: Array<{ harness: string; model?: string; prompt: string }>;
  timeout_seconds?: number;
  reply_prefix?: string;
  reply_suffix?: string;
  context_messages?: number;
  max_per_hour?: number;
  id: string;
  name: string;
  enabled: boolean;
  trigger_prefix: string;
  conversation_urns?: string[];
  harness: string;
  model?: string;
  system_prompt?: string;
  max_chars?: number;
  mode: AmaRuleMode;
  post_reply?: boolean;
  listen_self?: boolean;
}

export interface AmaConfig {
  enabled: boolean;
  reply_limit: number;
  rules: AmaRule[];
}

export interface AmaHarnessInfo {
  id: string;
  kind: "cli" | "http" | string;
  label: string;
  available: boolean;
  implemented: boolean;
}

export interface MrReviewResult {
  ok: boolean;
  kind: "mr_status" | "mr_approve" | string;
  mr_id?: string;
  outcome: string;
  message: string;
  error?: string;
  verified?: boolean;
  attempts?: number;
  write_attempted?: boolean;
}

export type AmaRunStatus = "running" | "completed" | "failed" | "stopped" | string;

export interface AmaRunRecord {
  steps?: Array<{ at: number; label: string }>;
  run_id: string;
  conversation_urn: string;
  source_id: string;
  rule_id: string;
  rule_name: string;
  harness: string;
  model?: string;
  query: string;
  session_key?: string;
  status: AmaRunStatus;
  reply: string;
  message?: string;
  mr?: MrReviewResult;
  l4_outcome?: string;
  approval_id?: string;
  error?: string;
  error_code?: string;
  started_at_ms: number;
  finished_at_ms?: number;
  duration_ms?: number;
}

export type AgentChatRole = "user" | "assistant";

export interface AgentChatTurn {
  method?: "agent" | "deterministic";
  role: AgentChatRole;
  content: string;
  created_at_ms: number;
  harness?: string;
}

export interface AgentChatSession {
  anchor_urn?: string;
  id: string;
  conversation_urn: string;
  source_id?: string;
  harness: string;
  title: string;
  created_at_ms: number;
  updated_at_ms: number;
  turns: AgentChatTurn[];
}

export interface AgentChatSendInput {
  anchor_urn?: string;
  conversation_urn: string;
  source_id?: string;
  session_id?: string;
  message: string;
  harness?: string;
  count?: number;
  message_ids?: string[];
}

export interface AgentChatSendResponse {
  session: AgentChatSession;
  reply: AgentChatTurn;
  method?: "agent" | "deterministic" | string;
}
