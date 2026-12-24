/**
 * Export canonical JSON Schema files for every One Persona v2 protocol domain
 * into `docs/protocols/schemas/`.
 *
 * Run via `pnpm --filter @one-persona/protocol build:schema`.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  AttachmentRefSchema,
  ContextEventSchema,
  ContextItemSchema,
  ConversationSchema,
  MessageSchema,
  ReadActorsSearchRequestSchema,
  ReadActorsSearchResponseSchema,
  ReadConversationsListRequestSchema,
  ReadConversationsListResponseSchema,
  ReadEventsPullRequestSchema,
  ReadEventsPullResponseSchema,
  ReadItemsQueryRequestSchema,
  ReadItemsQueryResponseSchema,
  ReadMediaFetchRequestSchema,
  ReadMediaFetchResponseSchema,
  ReadMessagesGetRequestSchema,
  ReadMessagesGetResponseSchema,
  ReadMessagesListRequestSchema,
  ReadMessagesListResponseSchema,
} from "../context-read.js";
import {
  ErrorEnvelopeSchema,
  EnvelopeMetaSchema,
  StreamFrameSchema,
  StreamSubscriptionSchema,
  SuccessEnvelopeSchema,
} from "../interaction-gateway.js";
import {
  JsonRpcErrorResponseSchema,
  JsonRpcNotificationSchema,
  JsonRpcRequestSchema,
  JsonRpcResponseSchema,
  JsonRpcSuccessResponseSchema,
  PluginHealthSchema,
  PluginManifestSchema,
} from "../plugin-wire.js";
import {
  ActionPreviewSchema,
  ActionRequestSchema,
  ActionResultSchema,
  ActionSpecSchema,
  ApprovalRecordSchema,
  SourceBindingSchema,
  WritePolicySchema,
} from "../write-permission.js";

const here = dirname(fileURLToPath(import.meta.url));
/** dist/scripts -> repo root is 4 levels up. */
const REPO_ROOT = resolve(here, "..", "..", "..", "..");
const OUT_DIR = resolve(REPO_ROOT, "docs", "protocols", "schemas");

const DRAFT = "https://json-schema.org/draft/2020-12/schema";

interface SchemaDoc {
  file: string;
  schema: Record<string, unknown>;
}

const manifestSchema = z.toJSONSchema(PluginManifestSchema, {
  target: "draft-2020-12",
  unrepresentable: "any",
});

const contextReadSchema = z.toJSONSchema(
  z.object({
    Conversation: ConversationSchema,
    Message: MessageSchema,
    ContextItem: ContextItemSchema,
    ContextEvent: ContextEventSchema,
    ActorRef: z.object({
      id: z.string().min(1),
      name: z.string(),
      alias: z.string().optional(),
      avatar_ref: z.string().optional(),
      is_bot: z.boolean().optional(),
      ext: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    }),
    AttachmentRef: AttachmentRefSchema,
    PageOfConversation: ReadConversationsListResponseSchema,
    PageOfMessage: ReadMessagesListResponseSchema,
    PageOfContextItem: ReadItemsQueryResponseSchema,
    ReadConversationsListRequest: ReadConversationsListRequestSchema,
    ReadConversationsListResponse: ReadConversationsListResponseSchema,
    ReadMessagesListRequest: ReadMessagesListRequestSchema,
    ReadMessagesListResponse: ReadMessagesListResponseSchema,
    ReadMessagesGetRequest: ReadMessagesGetRequestSchema,
    ReadMessagesGetResponse: ReadMessagesGetResponseSchema,
    ReadActorsSearchRequest: ReadActorsSearchRequestSchema,
    ReadActorsSearchResponse: ReadActorsSearchResponseSchema,
    ReadMediaFetchRequest: ReadMediaFetchRequestSchema,
    ReadMediaFetchResponse: ReadMediaFetchResponseSchema,
    ReadItemsQueryRequest: ReadItemsQueryRequestSchema,
    ReadItemsQueryResponse: ReadItemsQueryResponseSchema,
    ReadEventsPullRequest: ReadEventsPullRequestSchema,
    ReadEventsPullResponse: ReadEventsPullResponseSchema,
  }),
  // P0-4: reuse a single `$defs` entry for `AttachmentRef` (and any other
  // schema reused across properties) so every occurrence — including the
  // INLINE `Message.attachments` items inside `Message`, `PageOfMessage`,
  // `ReadMessagesGetResponse` and `ReadMessagesListResponse` — references the
  // same definition and therefore accepts `urn` (and the other fields). Without
  // `reused: "ref"` zod inlines the earlier-seen copy, which can drift from the
  // canonical `AttachmentRef` property.
  { target: "draft-2020-12", unrepresentable: "any", reused: "ref" },
);

const writePermissionSchema = z.toJSONSchema(
  z.object({
    WritePolicy: WritePolicySchema,
    SourceBinding: SourceBindingSchema,
    ActionSpec: ActionSpecSchema,
    ActionPreview: ActionPreviewSchema,
    ActionRequest: ActionRequestSchema,
    ActionResult: ActionResultSchema,
    ApprovalRecord: ApprovalRecordSchema,
  }),
  { target: "draft-2020-12", unrepresentable: "any" },
);

const interactionGatewaySchema = z.toJSONSchema(
  z.object({
    EnvelopeMeta: EnvelopeMetaSchema,
    ErrorEnvelope: ErrorEnvelopeSchema,
    SuccessEnvelope: SuccessEnvelopeSchema(z.unknown()),
    StreamSubscription: StreamSubscriptionSchema,
    StreamFrame: StreamFrameSchema,
  }),
  { target: "draft-2020-12", unrepresentable: "any" },
);

const pluginWireSchema = z.toJSONSchema(
  z.object({
    PluginManifest: PluginManifestSchema,
    PluginHealth: PluginHealthSchema,
    JsonRpcRequest: JsonRpcRequestSchema,
    JsonRpcNotification: JsonRpcNotificationSchema,
    JsonRpcSuccessResponse: JsonRpcSuccessResponseSchema,
    JsonRpcErrorResponse: JsonRpcErrorResponseSchema,
    JsonRpcResponse: JsonRpcResponseSchema,
  }),
  { target: "draft-2020-12", unrepresentable: "any" },
);

function withDraft(schema: Record<string, unknown>): Record<string, unknown> {
  // z.toJSONSchema emits `$schema`; ensure the stable draft URI is explicit.
  return { $schema: DRAFT, ...schema };
}

/**
 * zod's `.superRefine()` checks are not emitted into JSON Schema. These rules
 * are security-critical (see §3.3 and §4.1), so we inject their JSON Schema
 * equivalent after generation. The Zod validator and the exported JSON Schema
 * therefore enforce the same contract.
 */

/**
 * Full GUI write-policy rule. When `transport == "gui"` AND
 * `default == "allow_whitelist"`, the only legal shape is:
 *   unsafe_gui_whitelist == true AND whitelist_targets is exactly one explicit
 *   target (no wildcard `"*"`).
 * Expressed as a conditional `if/then` so non-gui `allow_whitelist` policies
 * stay unconstrained.
 */
const GUI_WHITELIST_RULE = {
  if: {
    type: "object",
    properties: {
      transport: { const: "gui" },
      default: { const: "allow_whitelist" },
    },
    required: ["transport", "default"],
  },
  then: {
    type: "object",
    properties: {
      unsafe_gui_whitelist: { const: true },
      whitelist_targets: {
        type: "array",
        minItems: 1,
        maxItems: 1,
        items: { not: { const: "*" } },
      },
    },
    required: ["unsafe_gui_whitelist", "whitelist_targets"],
  },
};

const FORBIDDEN_READ_ACTIONS = {
  // role === "read" AND capabilities contains any string starting with "actions."
  type: "object",
  properties: {
    role: { const: "read" },
    capabilities: {
      type: "array",
      contains: { type: "string", pattern: "^actions\\." },
    },
  },
  required: ["role", "capabilities"],
};

/**
 * Follow a path of property names through nested `.properties` maps to a
 * sub-schema (e.g. `["PluginManifest", "write_policy"]`).
 */
function resolvePath(
  schema: Record<string, unknown>,
  path: readonly string[],
): Record<string, unknown> {
  let current: Record<string, unknown> = schema;
  for (const key of path) {
    const properties = current.properties as Record<string, unknown> | undefined;
    const next = properties?.[key];
    if (!next || typeof next !== "object") {
      throw new Error(`cannot resolve schema path: ${path.join(".")}`);
    }
    current = next as Record<string, unknown>;
  }
  return current;
}

function appendAllOf(
  schema: Record<string, unknown>,
  path: readonly string[],
  rule: Record<string, unknown>,
): Record<string, unknown> {
  const target = resolvePath(schema, path);
  target.allOf = [...((target.allOf as unknown[]) ?? []), rule];
  return schema;
}

/** Inject `not: {required: ["error"]}` on a success response branch. */
function injectResponseExclusion(
  schema: Record<string, unknown>,
  propertyName: string,
  forbiddenField: string,
): Record<string, unknown> {
  return appendAllOf(schema, [propertyName], {
    not: { required: [forbiddenField] },
  });
}

// --- write-permission.schema.json -----------------------------------------
const writePermissionSchemaWithRules = appendAllOf(
  structuredClone(writePermissionSchema),
  ["WritePolicy"],
  GUI_WHITELIST_RULE,
);

// --- plugin-manifest.schema.json ------------------------------------------
// The standalone PluginManifest document is the manifest root itself, not a
// property, so both rules attach at the root.
const manifestSchemaWithRules = (() => {
  let copy = structuredClone(manifestSchema) as Record<string, unknown>;
  copy.allOf = [...((copy.allOf as unknown[]) ?? []), { not: FORBIDDEN_READ_ACTIONS }];
  copy = appendAllOf(copy, ["write_policy"], GUI_WHITELIST_RULE);
  return copy;
})();

// --- plugin-wire.schema.json ----------------------------------------------
const pluginWireSchemaWithRules = (() => {
  let copy = structuredClone(pluginWireSchema) as Record<string, unknown>;
  copy = appendAllOf(copy, ["PluginManifest"], {
    not: FORBIDDEN_READ_ACTIONS,
  });
  copy = appendAllOf(
    copy,
    ["PluginManifest", "write_policy"],
    GUI_WHITELIST_RULE,
  );
  // JSON-RPC 2.0: a response may not carry both `result` and `error`.
  copy = injectResponseExclusion(copy, "JsonRpcSuccessResponse", "error");
  copy = injectResponseExclusion(copy, "JsonRpcErrorResponse", "result");
  // The `JsonRpcResponse` union is exported as `anyOf` of the two branches.
  const anyOf = (copy.properties as Record<string, unknown>)["JsonRpcResponse"] as
    | Record<string, unknown>
    | undefined;
  if (anyOf) {
    const branches = anyOf.anyOf as unknown[] | undefined;
    if (branches) {
      for (const branch of branches) {
        if (!branch || typeof branch !== "object") continue;
        const b = branch as Record<string, unknown>;
        const required = (b.required as string[] | undefined) ?? [];
        // Branch identity is its `required` list: a success branch requires
        // `result` (forbid `error`), an error branch requires `error`
        // (forbid `result`). (Both branches declare both properties because
        // zod emits the optional `undefined` field as `{}`.)
        if (required.includes("result") && !required.includes("error")) {
          b.allOf = [...((b.allOf as unknown[]) ?? []), { not: { required: ["error"] } }];
        } else if (required.includes("error") && !required.includes("result")) {
          b.allOf = [...((b.allOf as unknown[]) ?? []), { not: { required: ["result"] } }];
        }
      }
    }
  }
  return copy;
})();

// --- context-read.schema.json ----------------------------------------------
const contextReadSchemaWithRules = (() => {
  let copy = structuredClone(contextReadSchema) as Record<string, unknown>;
  // ReadMediaFetchResponse: must carry data_base64 or local_path.
  copy = appendAllOf(copy, ["ReadMediaFetchResponse"], {
    anyOf: [{ required: ["data_base64"] }, { required: ["local_path"] }],
  });
  // ReadMessagesListRequest: before_cursor and after_cursor (both non-null
  // strings) are mutually exclusive — null is allowed on either side.
  copy = appendAllOf(copy, ["ReadMessagesListRequest"], {
    not: {
      properties: {
        before_cursor: { type: "string" },
        after_cursor: { type: "string" },
      },
      required: ["before_cursor", "after_cursor"],
    },
  });
  return copy;
})();

// --- interaction-gateway.schema.json ---------------------------------------
const interactionGatewaySchemaWithRules = (() => {
  const copy = structuredClone(interactionGatewaySchema) as Record<string, unknown>;
  const sub = resolvePath(copy, ["StreamSubscription", "topics"]);
  sub.uniqueItems = true;
  return copy;
})();

const docs: SchemaDoc[] = [
  {
    file: "plugin-manifest.schema.json",
    schema: withDraft({
      $id: "https://one-persona.dev/schemas/v1/plugin-manifest.schema.json",
      title: "One Persona Plugin Manifest (one-persona-plugin.json)",
      ...manifestSchemaWithRules,
    }),
  },
  {
    file: "context-read.schema.json",
    schema: withDraft({
      $id: "https://one-persona.dev/schemas/v1/context-read.schema.json",
      title: "One Persona Context Read Protocol v1",
      ...contextReadSchemaWithRules,
    }),
  },
  {
    file: "write-permission.schema.json",
    schema: withDraft({
      $id: "https://one-persona.dev/schemas/v1/write-permission.schema.json",
      title: "One Persona Write & Permission Isolation Protocol v1",
      ...writePermissionSchemaWithRules,
    }),
  },
  {
    file: "interaction-gateway.schema.json",
    schema: withDraft({
      $id: "https://one-persona.dev/schemas/v1/interaction-gateway.schema.json",
      title: "One Persona Interaction Gateway Protocol v1",
      ...interactionGatewaySchemaWithRules,
    }),
  },
  {
    file: "plugin-wire.schema.json",
    schema: withDraft({
      $id: "https://one-persona.dev/schemas/v1/plugin-wire.schema.json",
      title: "One Persona Plugin Wire Protocol v1",
      ...pluginWireSchemaWithRules,
    }),
  },
];

async function main(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true });
  for (const doc of docs) {
    const target = resolve(OUT_DIR, doc.file);
    await writeFile(target, `${JSON.stringify(doc.schema, null, 2)}\n`, "utf8");
    console.log(`wrote ${doc.file}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
