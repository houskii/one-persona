/**
 * Maps the fixture manifest's `schema` names to TS validation logic.
 *
 * Validation is either a Zod schema or a semantic check (approval state
 * transitions, which are not a shape but a state-machine rule).
 */
import {
  ActionRequestSchema,
  ActionResultSchema,
  ApprovalRecordSchema,
  canTransitionApproval,
  ContextEventSchema,
  ContextItemSchema,
  ConversationSchema,
  JsonRpcNotificationSchema,
  JsonRpcRequestSchema,
  JsonRpcResponseSchema,
  MessageSchema,
  PluginManifestSchema,
  validateApprovalHistory,
  validateEventSequence,
  WritePolicySchema,
  type ApprovalRecord,
  type ApprovalState,
  type ContextEvent,
} from "@one-persona/protocol";

export interface ValidationOutcome {
  ok: boolean;
  errors: string[];
}

type Validator = (value: unknown) => ValidationOutcome;

function zodValidator(schema: { safeParse: (v: unknown) => { success: boolean; error?: unknown } }): Validator {
  return (value) => {
    const result = schema.safeParse(value);
    if (result.success) return { ok: true, errors: [] };
    const issues = (result.error as { issues?: { path: PropertyKey[]; message: string }[] })?.issues ?? [];
    return {
      ok: false,
      errors: issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`),
    };
  };
}

/**
 * Approval transition fixture: history must be a legal walk of the state
 * machine and end in record.state.
 */
const approvalTransitionValidator: Validator = (value) => {
  const parsed = ApprovalRecordSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (i) => `${i.path.join(".") || "<root>"}: ${i.message}`,
      ),
    };
  }
  const record = parsed.data as ApprovalRecord;
  const problems = validateApprovalHistory(record);
  if (problems.length > 0) return { ok: false, errors: problems };
  // Also verify every adjacent edge through the exported predicate.
  for (const event of record.history) {
    if (event.from === null) continue;
    if (!canTransitionApproval(event.from as ApprovalState, event.to as ApprovalState)) {
      return { ok: false, errors: [`illegal transition ${event.from} -> ${event.to}`] };
    }
  }
  return { ok: true, errors: [] };
};

/**
 * A `read.events.pull` batch: each item must match ContextEventSchema and the
 * `seq` values must be strictly increasing (validateEventSequence).
 */
const contextEventSequenceValidator: Validator = (value) => {
  if (!Array.isArray(value)) {
    return { ok: false, errors: ["read.events.pull response must be an array"] };
  }
  const events = value as ContextEvent[];
  const problems: string[] = [];
  events.forEach((event, index) => {
    const one = ContextEventSchema.safeParse(event);
    if (!one.success) {
      problems.push(
        `events[${index}]: ${one.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
  });
  problems.push(...validateEventSequence(events));
  return problems.length > 0 ? { ok: false, errors: problems } : { ok: true, errors: [] };
};

const REGISTRY: Record<string, Validator> = {
  Conversation: zodValidator(ConversationSchema),
  Message: zodValidator(MessageSchema),
  ContextItem: zodValidator(ContextItemSchema),
  ContextEvent: zodValidator(ContextEventSchema),
  ContextEventSequence: contextEventSequenceValidator,
  PluginManifest: zodValidator(PluginManifestSchema),
  ApprovalRecord: zodValidator(ApprovalRecordSchema),
  ApprovalTransition: approvalTransitionValidator,
  ActionRequest: zodValidator(ActionRequestSchema),
  ActionResult: zodValidator(ActionResultSchema),
  WritePolicy: zodValidator(WritePolicySchema),
  JsonRpcRequest: zodValidator(JsonRpcRequestSchema),
  JsonRpcResponse: zodValidator(JsonRpcResponseSchema),
  JsonRpcNotification: zodValidator(JsonRpcNotificationSchema),
};

export function getValidator(schemaName: string): Validator {
  const validator = REGISTRY[schemaName];
  if (!validator) throw new Error(`no TS validator registered for schema "${schemaName}"`);
  return validator;
}

/** Parse with the matching schema, returning the payload for round-trip checks. */
export function parseWithRegistry<S extends string>(
  schemaName: S,
  value: unknown,
): unknown {
  const validator = getValidator(schemaName);
  const outcome = validator(value);
  if (!outcome.ok) {
    throw new Error(`${schemaName} rejected fixture: ${outcome.errors.join("; ")}`);
  }
  // We need the *parsed/typed* object for round-trip; re-run the Zod schema.
  const zod = ZOD_BY_NAME[schemaName];
  if (zod) return zod.parse(value);
  return value;
}

const ZOD_BY_NAME: Record<string, { parse: (v: unknown) => unknown }> = {
  Conversation: ConversationSchema,
  Message: MessageSchema,
  ContextItem: ContextItemSchema,
  ContextEvent: ContextEventSchema,
  PluginManifest: PluginManifestSchema,
  ApprovalRecord: ApprovalRecordSchema,
  ActionRequest: ActionRequestSchema,
  ActionResult: ActionResultSchema,
  WritePolicy: WritePolicySchema,
  JsonRpcRequest: JsonRpcRequestSchema,
  JsonRpcResponse: JsonRpcResponseSchema,
  JsonRpcNotification: JsonRpcNotificationSchema,
};
