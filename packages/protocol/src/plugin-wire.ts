/**
 * Plugin Wire Protocol v1 (docs/protocols/v2-protocol-and-plan.md §4.1).
 *
 * - Manifest file: `one-persona-plugin.json`.
 * - Transport: JSON-RPC 2.0 over stdio (NDJSON, one frame per line) or Unix socket.
 * - Isolation rule: a `role: "read"` manifest must not declare any `actions.*`
 *   capability — the gateway rejects such registrations outright.
 */
import { z } from "zod";
import { DriverRoleSchema, RiskLevelSchema, WritePolicySchema } from "./write-permission.js";

export const PLUGIN_MANIFEST_PROTOCOL_VERSION = "1.0" as const;
export const PLUGIN_MANIFEST_FILENAME = "one-persona-plugin.json" as const;

/** `read.*` capabilities exposed as read-only tools. */
export const ReadCapabilitySchema = z
  .string()
  .regex(
    /^read\.[a-z][a-z0-9_.]*$/,
    "read.* capability names must look like read.conversations.list",
  );
/** `tools.*` capabilities exposed to agents as read-only tools. */
export const ToolCapabilitySchema = z
  .string()
  .regex(/^tools\.[a-z][a-z0-9_.]*$/, "tools.* names must look like tools.search");
/** `actions.*` capabilities are write actions; only write/hybrid/memory may declare them. */
export const ActionCapabilitySchema = z
  .string()
  .regex(
    /^actions\.[a-z][a-z0-9_.]*$/,
    "actions.* capability names must look like actions.send_message",
  );

export const PluginCapabilitySchema = z.string().min(1);
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

/** Declared capability policy: every capability must belong to a known namespace. */
export const CAPABILITY_NAMESPACES = ["read.", "tools.", "actions.", "events.", "memory."] as const;

export const PluginPermissionSchema = z.enum([
  "fs.read",
  "fs.read_media",
  "net.http",
  "gui.automation",
  "keychain.read",
  "clipboard.read",
  "clipboard.write",
  "screen.capture",
]);
export type PluginPermission = z.infer<typeof PluginPermissionSchema>;

export const PluginRuntimeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("stdio"),
    /** argv to launch the plugin; first element is the executable. */
    command: z.array(z.string().min(1)).min(1),
    env: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    kind: z.literal("unix_socket"),
    /** Socket path or address the plugin listens on / connects to. */
    command: z.array(z.string().min(1)).min(1).optional(),
    path: z.string().min(1).optional(),
  }),
]);
export type PluginRuntime = z.infer<typeof PluginRuntimeSchema>;

/** JSON Schema (draft 2020-12) describing plugin config. */
export const PluginConfigSchemaSchema = z.record(z.string(), z.unknown());
export type PluginConfigSchema = z.infer<typeof PluginConfigSchemaSchema>;

/**
 * `one-persona-plugin.json`.
 *
 * Note on the isolation rule: `role: "read"` cannot declare `actions.*`. The
 * refinement is checked on the declared `capabilities` array.
 */
export const PluginManifestSchema = z
  .object({
    protocol_version: z.literal(PLUGIN_MANIFEST_PROTOCOL_VERSION),
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]{1,63}$/, "plugin id must be kebab/snake lowercase"),
    name: z.string().min(1).optional(),
    version: z.string().regex(/^\d+\.\d+\.\d+([-+].+)?$/, "semver required"),
    description: z.string().optional(),
    role: DriverRoleSchema,
    runtime: PluginRuntimeSchema,
    /** e.g. `["read.conversations.list", "read.messages.list"]` */
    capabilities: z.array(PluginCapabilitySchema).default([]),
    config_schema: PluginConfigSchemaSchema.default({
      type: "object",
      properties: {},
    }),
    permissions: z.array(PluginPermissionSchema).default([]),
    /** Command used by the plugin to refresh auth (e.g. browser cookie capture). */
    auth_command: z.array(z.string().min(1)).optional(),
    /** Risk classification for write drivers; ignored for read-only plugins. */
    risk_level: RiskLevelSchema.optional(),
    /**
     * Optional write gate policy declared by a write/hybrid plugin (same shape
     * as a source binding's `write_policy`). The gateway's policy gate still
     * applies; this lets a driver advertise its default/limits.
     */
    write_policy: WritePolicySchema.optional(),
    protocol_versions: z.array(z.string()).optional(),
    ext: z.record(z.string(), z.unknown()).optional(),
  })
  // Declarative form of the isolation rule (survives JSON Schema export):
  // a read-only manifest's capability list contains no `actions.*` entry.
  .refine(
    (manifest) =>
      manifest.role !== "read" ||
      !manifest.capabilities.some((cap) => cap.startsWith("actions.")),
    {
      message: 'role="read" plugins must not declare actions.* capabilities',
      path: ["capabilities"],
    },
  )
  .superRefine((manifest, ctx) => {
    // Isolation layer 1: read-only role may never register write actions.
    if (manifest.role === "read") {
      const writeCaps = manifest.capabilities.filter((cap) =>
        cap.startsWith("actions."),
      );
      if (writeCaps.length > 0) {
        ctx.addIssue({
          code: "custom",
          path: ["capabilities"],
          message: `role="read" plugins must not declare actions.* capabilities (found: ${writeCaps.join(", ")})`,
        });
      }
    }
    for (const cap of manifest.capabilities) {
      if (!CAPABILITY_NAMESPACES.some((ns) => cap.startsWith(ns))) {
        ctx.addIssue({
          code: "custom",
          path: ["capabilities"],
          message: `unknown capability namespace: ${cap}`,
        });
      }
    }
  });
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

/** Standard plugin health state machine. */
export const HealthStatusSchema = z.enum([
  "ok",
  "starting",
  "degraded",
  "auth_required",
  "unimplemented",
  "error",
]);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

export const PluginHealthSchema = z.object({
  status: HealthStatusSchema,
  message: z.string().optional(),
  checked_at_ms: z.number().int().nonnegative().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type PluginHealth = z.infer<typeof PluginHealthSchema>;

/** Lifecycle methods of Plugin Wire Protocol v1. */
export const PLUGIN_LIFECYCLE_METHODS = {
  initialize: "plugin.initialize",
  health: "plugin.health",
  shutdown: "plugin.shutdown",
  eventEmit: "event.emit",
  actionsList: "actions.list",
  actionsPreview: "actions.preview",
  actionsExecute: "actions.execute",
} as const;

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 envelopes (transport: NDJSON over stdio or Unix socket)
// ---------------------------------------------------------------------------

export const JSONRPC_VERSION = "2.0" as const;

export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type JsonRpcError = z.infer<typeof JsonRpcErrorSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema,
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.string().min(1),
  params: z.unknown().optional(),
});
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export const JsonRpcSuccessResponseSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema,
  result: z.unknown(),
  error: z.undefined().optional(),
});
export const JsonRpcErrorResponseSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: JsonRpcIdSchema.nullable(),
  error: JsonRpcErrorSchema,
  result: z.undefined().optional(),
});
export const JsonRpcResponseSchema = z.union([
  JsonRpcSuccessResponseSchema,
  JsonRpcErrorResponseSchema,
]);
export type JsonRpcResponse = z.infer<typeof JsonRpcResponseSchema>;

/** Standard JSON-RPC 2.0 error codes plus One Persona plugin codes. */
export const JSON_RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** Standard One Persona plugin error codes (-32001..-32007). */
  plugin: {
    authRequired: -32001,
    permissionDenied: -32002,
    rateLimited: -32003,
    transientMirrorError: -32004,
    targetMismatch: -32005,
    unimplemented: -32006,
    ambiguousWrite: -32007,
  },
} as const;

/** Map error code -> human/machine name, e.g. `-32001 -> auth_required`. */
export const JSON_RPC_PLUGIN_ERROR_NAMES: Readonly<Record<number, string>> = {
  [-32001]: "auth_required",
  [-32002]: "permission_denied",
  [-32003]: "rate_limited",
  [-32004]: "transient_mirror_error",
  [-32005]: "target_mismatch",
  [-32006]: "unimplemented",
  [-32007]: "ambiguous_write",
};

/** All standard One Persona plugin error codes as a tuple (-32001..-32007). */
export const PLUGIN_ERROR_CODES = [
  -32001, -32002, -32003, -32004, -32005, -32006, -32007,
] as const;
export type PluginErrorCode = (typeof PLUGIN_ERROR_CODES)[number];

/** Build a JSON-RPC error payload for one of the standard plugin codes. */
export function jsonRpcError(
  code: number,
  message: string,
  data?: unknown,
): JsonRpcError {
  return data === undefined ? { code, message } : { code, message, data };
}
