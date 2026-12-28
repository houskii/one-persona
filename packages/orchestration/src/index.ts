/**
 * @one-persona/orchestration — L3 orchestration layer.
 *
 * Left side: unified `AgentPool` over CLI agents (`codex`, `claude`, `orca`,
 * `agy`, `dsh`, `cli`) and HTTP LLMs (`llm-api`).
 * Middle: `EventPump` consuming `op-contextd`'s monotonic `seq` stream with a
 * persisted `after_seq` cursor and an `OrchestrationEventBus` for Phase 4's
 * `/api/v1/stream`.
 * Right side: 4 unified context scenarios (curator, scheduler, webhooks,
 * auto-reply) that work identically across every logical source and only ever
 * reach L4 through `ContextGatewayClient`.
 */
export * from "./gateway.js";
export * from "./util/bus.js";
export * from "./util/state-file.js";
export * from "./util/process.js";
export * from "./agents/types.js";
export * from "./agents/cli-runner.js";
export * from "./agents/cli-agents.js";
export * from "./agents/llm-api.js";
export * from "./agents/agent-pool.js";
export * from "./agents/mr-review.js";
export * from "./agents/ama.js";
export * from "./agents/agent-chat.js";
export * from "./consumer/event-pump.js";
export * from "./consumer/normalize.js";
export * from "./media/vision-ocr.js";
export * from "./scenarios/cron.js";
export * from "./scenarios/curator.js";
export * from "./scenarios/scheduler.js";
export * from "./scenarios/webhooks.js";
export * from "./scenarios/auto-reply.js";
export * from "./scenarios/backfill.js";
export * from "./scenarios/custom-analysis.js";
export * from "./orchestrator.js";
export * from "./scenarios/scoped-graph.js";
