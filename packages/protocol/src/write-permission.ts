/**
 * Write & Permission Isolation Protocol v1 (docs/protocols/v2-protocol-and-plan.md §3).
 *
 * Security invariants encoded in the schemas / validators:
 * 1. `transport === "gui"` MUST NOT use `allow_whitelist` unless the caller
 *    explicitly sets `unsafe_gui_whitelist: true` (default rejected).
 * 2. `ActionRequest.idempotency_key` is mandatory and non-empty.
 * 3. Approval transitions follow the state machine in §3.4; terminal states have
 *    no outgoing edges (`canTransitionApproval`).
 */
import { z } from "zod";
import { UrnSchema } from "./context-read.js";

/** Driver roles, shared by the plugin manifest and source bindings. */
export const DriverRoleSchema = z.enum(["read", "write", "memory", "hybrid"]);
export type DriverRole = z.infer<typeof DriverRoleSchema>;

export const WriteTransportSchema = z.enum(["http", "gui", "api", "local"]);
export type WriteTransport = z.infer<typeof WriteTransportSchema>;

export const RiskLevelSchema = z.enum(["low", "medium", "high"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const WritePolicyModeSchema = z.enum([
  "deny",
  "confirm",
  "allow_whitelist",
]);
export type WritePolicyMode = z.infer<typeof WritePolicyModeSchema>;

/** Whitelist target: a conversation URN, or `*` only when the user opts in. */
export const WhitelistTargetSchema = z.union([
  UrnSchema,
  z.literal("*"),
]);
export type WhitelistTarget = z.infer<typeof WhitelistTargetSchema>;

/**
 * `WritePolicy` gates every `actions.*` call.
 *
 * GUI rule: a `gui` transport can never silently auto-send. `allow_whitelist`
 * is rejected for `transport: "gui"` unless `unsafe_gui_whitelist` is literally
 * `true` (a deliberate, per-source dangerous switch that must also pin a single
 * whitelist target).
 */
export const WritePolicySchema = z
  .object({
    default: WritePolicyModeSchema,
    whitelist_targets: z.array(WhitelistTargetSchema).default([]),
    rate_limit_per_hour: z.number().int().min(1).max(100_000).optional(),
    transport: WriteTransportSchema.optional(),
    /** Dangerous opt-in required to combine `transport: "gui"` with `allow_whitelist`. */
    unsafe_gui_whitelist: z.boolean().optional(),
  })
  .superRefine((policy, ctx) => {
    if (policy.transport !== "gui") return;
    if (policy.default !== "allow_whitelist") return;
    if (policy.unsafe_gui_whitelist !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message:
          'transport="gui" forbids write policy "allow_whitelist" unless unsafe_gui_whitelist is explicitly true',
      });
      return;
    }
    // Even with the dangerous opt-in, constrain it to exactly one explicit target.
    const targets = policy.whitelist_targets;
    if (targets.length !== 1 || targets[0] === "*") {
      ctx.addIssue({
        code: "custom",
        path: ["whitelist_targets"],
        message:
          'transport="gui" with unsafe_gui_whitelist requires exactly one explicit whitelist target (no wildcard)',
      });
    }
  });
export type WritePolicy = z.infer<typeof WritePolicySchema>;

/**
 * A logical source binds one ReadDriver + one WriteDriver, each with its own
 * `write_policy`. `write_enabled` defaults to false (fail closed).
 */
export const SourceBindingSchema = z.object({
  source_id: z.string().min(1),
  read_driver: z.string().min(1).optional(),
  write_driver: z.string().min(1).optional(),
  write_enabled: z.boolean().default(false),
  write_policy: WritePolicySchema,
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type SourceBinding = z.infer<typeof SourceBindingSchema>;

export const ActionSpecSchema = z.object({
  /** Action name, e.g. `send_message`, `reply_message`, `react`, `mark_read`. */
  name: z.string().min(1),
  description: z.string().optional(),
  transport: WriteTransportSchema,
  risk_level: RiskLevelSchema,
  /** JSON Schema object describing accepted arguments. */
  args_schema: z.record(z.string(), z.unknown()).default({
    type: "object",
    properties: {},
  }),
});
export type ActionSpec = z.infer<typeof ActionSpecSchema>;

/** Side-effect-free human readable preview shown in the approval dialog. */
export const ActionPreviewSchema = z.object({
  action: z.string().min(1),
  /** Human-readable summary (target conversation, content, quote, risk hint). */
  summary: z.string().min(1),
  target: z
    .object({
      conversation_urn: UrnSchema.optional(),
      title: z.string().optional(),
    })
    .optional(),
  warnings: z.array(z.string()).default([]),
  expires_at_ms: z.number().int().nonnegative().optional(),
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type ActionPreview = z.infer<typeof ActionPreviewSchema>;

export const ApprovalStateSchema = z.enum([
  "proposed",
  "denied",
  "pending_approval",
  "rejected",
  "executing",
  "awaiting_receipt",
  "verified",
  "unconfirmed",
  "failed",
]);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

export const ApprovalEventSchema = z.object({
  at_ms: z.number().int().nonnegative(),
  from: ApprovalStateSchema.nullable(),
  to: ApprovalStateSchema,
  actor: z.string().optional(),
  reason: z.string().optional(),
});
export type ApprovalEvent = z.infer<typeof ApprovalEventSchema>;

/** Persistent ledger entry for one proposed write action. */
export const ApprovalRecordSchema = z.object({
  id: z.string().min(1),
  source_id: z.string().min(1),
  action: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  risk_level: RiskLevelSchema,
  transport: WriteTransportSchema,
  state: ApprovalStateSchema,
  /** Server-side ledger key; required before execution, unique across actions. */
  idempotency_key: z.string().min(1),
  preview: ActionPreviewSchema.optional(),
  requested_by: z.string().min(1),
  created_at_ms: z.number().int().nonnegative(),
  updated_at_ms: z.number().int().nonnegative(),
  expires_at_ms: z.number().int().nonnegative().optional(),
  /** Driver-side receipt handle once submitted. */
  driver_ref: z.string().optional(),
  history: z.array(ApprovalEventSchema).default([]),
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ActionRequestSchema = z.object({
  source_id: z.string().min(1),
  action: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  /** Must be non-empty: the ledger's dedupe key for exactly-once writes. */
  idempotency_key: z.string().min(1),
  /** Optional caller hint; the policy gate still decides the outcome. */
  requested_by: z.string().optional(),
  approval_id: z.string().min(1).optional(),
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type ActionRequest = z.infer<typeof ActionRequestSchema>;

export const ActionOutcomeSchema = z.enum([
  "accepted",
  "failed",
  "approval_required",
  "denied",
]);
export type ActionOutcome = z.infer<typeof ActionOutcomeSchema>;

export const ActionResultSchema = z.object({
  outcome: ActionOutcomeSchema,
  approval_id: z.string().min(1).optional(),
  driver_ref: z.string().min(1).optional(),
  state: ApprovalStateSchema.optional(),
  error: z
    .object({
      code: z.string().min(1),
      message: z.string().min(1),
      details: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  executed_at_ms: z.number().int().nonnegative().optional(),
  ext: z.record(z.string(), z.unknown()).optional(),
});
export type ActionResult = z.infer<typeof ActionResultSchema>;

// ---------------------------------------------------------------------------
// Approval state machine (§3.4)
// ---------------------------------------------------------------------------

/**
 * Allowed state transitions. Mirrors the Mermaid diagram in §3.4:
 *   proposed -> denied | pending_approval | executing
 *   pending_approval -> rejected | executing
 *   executing -> failed | awaiting_receipt
 *   awaiting_receipt -> verified | unconfirmed
 * Terminal states (denied/rejected/failed/verified/unconfirmed) have no outgoing edges.
 */
export const APPROVAL_TRANSITIONS: Readonly<
  Record<ApprovalState, readonly ApprovalState[]>
> = {
  proposed: ["denied", "pending_approval", "executing"],
  pending_approval: ["rejected", "executing"],
  executing: ["failed", "awaiting_receipt"],
  awaiting_receipt: ["verified", "unconfirmed"],
  denied: [],
  rejected: [],
  failed: [],
  verified: [],
  unconfirmed: [],
};

/** Terminal states must never be re-entered or left. */
export const APPROVAL_TERMINAL_STATES: readonly ApprovalState[] = [
  "denied",
  "rejected",
  "failed",
  "verified",
  "unconfirmed",
];

/** True when `from -> to` is a legal edge of the approval state machine. */
export function canTransitionApproval(
  from: ApprovalState,
  to: ApprovalState,
): boolean {
  if (from === to) return false;
  return APPROVAL_TRANSITIONS[from].includes(to);
}

/**
 * Apply a transition, returning the next state or throwing when illegal.
 * The only mutation path callers should use on approval state.
 */
export function transitionApproval(
  from: ApprovalState,
  to: ApprovalState,
): ApprovalState {
  if (!canTransitionApproval(from, to)) {
    throw new TypeError(`illegal approval transition: ${from} -> ${to}`);
  }
  return to;
}

/**
 * Guard that an `ApprovalRecord`'s history is a legal walk of the state
 * machine and ends in `record.state`. Used by the conformance suite and the
 * gateway ledger before persisting.
 */
export function validateApprovalHistory(record: ApprovalRecord): string[] {
  const problems: string[] = [];
  let current: ApprovalState | null = null;
  for (let i = 0; i < record.history.length; i += 1) {
    const event = record.history[i];
    if (!event) continue;
    if (i === 0) {
      if (event.from !== null) {
        problems.push(`history[0].from must be null, got ${event.from}`);
      }
    } else if (event.from !== current) {
      problems.push(
        `history[${i}].from (${String(event.from)}) != previous state (${String(current)})`,
      );
    }
    if (event.from === null) {
      if (event.to !== "proposed") {
        problems.push(`history[0].to must be "proposed", got ${event.to}`);
      }
    } else if (!canTransitionApproval(event.from, event.to)) {
      problems.push(`illegal transition at history[${i}]: ${event.from} -> ${event.to}`);
    }
    current = event.to;
  }
  if (record.history.length > 0 && current !== record.state) {
    problems.push(
      `history ends in ${String(current)} but record.state is ${record.state}`,
    );
  }
  if (record.history.length === 0 && record.state !== "proposed") {
    problems.push(
      `record.state ${record.state} requires a non-empty history from "proposed"`,
    );
  }
  return problems;
}

/** Standard write error codes surfaced by the gateway / write drivers. */
export const WRITE_ERROR_CODES = {
  policyDenied: "policy_denied",
  writeUnavailable: "write_unavailable",
  approvalRequired: "approval_required",
  userActiveDeferred: "user_active_deferred",
  targetMismatch: "target_mismatch",
  ambiguousWrite: "ambiguous_write",
  duplicateIdempotencyKey: "duplicate_idempotency_key",
} as const;
