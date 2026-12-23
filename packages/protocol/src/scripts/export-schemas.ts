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
  { target: "draft-2020-12", unrepresentable: "any" },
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
 * zod's `.superRefine()` checks are not emitted into JSON Schema. These two
 * rules are security-critical (see §3.3 and §4.1), so we inject their JSON
 * Schema equivalent (`not` clause) after generation. The Zod validator and
 * the exported JSON Schema therefore enforce the same contract.
 */
const FORBIDDEN_GUI_WHITELIST = {
  // transport === "gui" AND default === "allow_whitelist" AND unsafe_gui_whitelist !== true
  type: "object",
  properties: {
    transport: { const: "gui" },
    default: { const: "allow_whitelist" },
    unsafe_gui_whitelist: { not: { const: true } },
  },
  required: ["transport", "default"],
  // Note: `unsafe_gui_whitelist` is absent from `required`; `not: {const:true}`
  // also matches when the property is missing (undefined), so absence is rejected.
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

function injectRule(
  schema: Record<string, unknown>,
  propertyName: string,
  forbidden: Record<string, unknown>,
): Record<string, unknown> {
  const properties = schema.properties as Record<string, unknown> | undefined;
  const target = properties?.[propertyName];
  if (!target || typeof target !== "object") {
    throw new Error(`cannot inject rule into missing schema target: ${propertyName}`);
  }
  const targetObj = target as Record<string, unknown>;
  targetObj.allOf = [...((targetObj.allOf as unknown[]) ?? []), { not: forbidden }];
  return schema;
}

const writePermissionSchemaWithRules = injectRule(
  structuredClone(writePermissionSchema),
  "WritePolicy",
  FORBIDDEN_GUI_WHITELIST,
);

// The standalone PluginManifest document is the manifest root itself, not a
// property, so inject the read/actions rule straight onto it.
const manifestSchemaWithRules = (() => {
  const copy = structuredClone(manifestSchema) as Record<string, unknown>;
  copy.allOf = [...((copy.allOf as unknown[]) ?? []), { not: FORBIDDEN_READ_ACTIONS }];
  return copy;
})();

const pluginWireSchemaWithRules = injectRule(
  structuredClone(pluginWireSchema),
  "PluginManifest",
  FORBIDDEN_READ_ACTIONS,
);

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
      ...contextReadSchema,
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
      ...interactionGatewaySchema,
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
