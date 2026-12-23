/**
 * Real Draft 2020-12 JSON Schema validation of the shared fixtures against
 * the canonical schemas exported by `@one-persona/protocol`'s `build:schema`
 * (`docs/protocols/schemas/*.schema.json`).
 *
 * This closes the loop on the SSOT claim: the published JSON Schema files
 * themselves — not just the Zod runtime validators — must accept every valid
 * fixture and reject the invalid ones.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";

const here = dirname(fileURLToPath(import.meta.url));
/** src -> tests/conformance -> repo root */
export const SCHEMA_DIR = resolve(
  here,
  "..",
  "..",
  "..",
  "docs",
  "protocols",
  "schemas",
);

export type SchemaFile =
  | "context-read.schema.json"
  | "write-permission.schema.json"
  | "plugin-manifest.schema.json"
  | "plugin-wire.schema.json"
  | "interaction-gateway.schema.json";

/** Where a fixture's schema name lives inside an exported JSON Schema file. */
export interface SchemaTarget {
  file: SchemaFile;
  /**
   * JSON pointer-ish path inside the schema document:
   * - `root`: the document itself is the schema
   * - `properties.<Name>`: a named schema inside `properties`
   * - `arrayOf:<Name>`: a JSON array whose items match `properties.<Name>`
   */
  target: "root" | { property: string } | { arrayOf: string };
}

/**
 * Fixture manifest `schema` name -> exported JSON Schema location.
 *
 * Semantic-only rules (approval transition history, ContextEventSequence
 * monotonicity) are validated by the runtime TS/Rust validators; their shape
 * portion still maps to the closest exported schema so kind mismatches are
 * caught by Ajv too.
 */
export const SCHEMA_TARGETS: Record<string, SchemaTarget> = {
  Conversation: { file: "context-read.schema.json", target: { property: "Conversation" } },
  Message: { file: "context-read.schema.json", target: { property: "Message" } },
  ContextItem: { file: "context-read.schema.json", target: { property: "ContextItem" } },
  ContextEvent: { file: "context-read.schema.json", target: { property: "ContextEvent" } },
  ContextEventSequence: {
    file: "context-read.schema.json",
    target: { arrayOf: "ContextEvent" },
  },
  ActorRef: { file: "context-read.schema.json", target: { property: "ActorRef" } },
  PluginManifest: { file: "plugin-wire.schema.json", target: { property: "PluginManifest" } },
  WritePolicy: { file: "write-permission.schema.json", target: { property: "WritePolicy" } },
  SourceBinding: { file: "write-permission.schema.json", target: { property: "SourceBinding" } },
  ActionSpec: { file: "write-permission.schema.json", target: { property: "ActionSpec" } },
  ActionPreview: { file: "write-permission.schema.json", target: { property: "ActionPreview" } },
  ActionRequest: { file: "write-permission.schema.json", target: { property: "ActionRequest" } },
  ActionResult: { file: "write-permission.schema.json", target: { property: "ActionResult" } },
  ApprovalRecord: { file: "write-permission.schema.json", target: { property: "ApprovalRecord" } },
  ApprovalTransition: {
    file: "write-permission.schema.json",
    target: { property: "ApprovalRecord" },
  },
  JsonRpcRequest: { file: "plugin-wire.schema.json", target: { property: "JsonRpcRequest" } },
  JsonRpcNotification: {
    file: "plugin-wire.schema.json",
    target: { property: "JsonRpcNotification" },
  },
  JsonRpcResponse: { file: "plugin-wire.schema.json", target: { property: "JsonRpcResponse" } },
  JsonRpcSuccessResponse: {
    file: "plugin-wire.schema.json",
    target: { property: "JsonRpcSuccessResponse" },
  },
  JsonRpcErrorResponse: {
    file: "plugin-wire.schema.json",
    target: { property: "JsonRpcErrorResponse" },
  },
  // Request/response shapes directly targetable by the schema invariant tests.
  ReadMediaFetchResponse: {
    file: "context-read.schema.json",
    target: { property: "ReadMediaFetchResponse" },
  },
  ReadMessagesListRequest: {
    file: "context-read.schema.json",
    target: { property: "ReadMessagesListRequest" },
  },
  StreamSubscription: {
    file: "interaction-gateway.schema.json",
    target: { property: "StreamSubscription" },
  },
};

/** Build a standalone Ajv 2020-12 validator for the schema a fixture maps to. */
export function buildAjvValidator(schemaName: string): {
  validate: (value: unknown) => boolean;
  errors: () => unknown[] | null;
  target: SchemaTarget;
} {
  const target = SCHEMA_TARGETS[schemaName];
  if (!target) throw new Error(`no JSON Schema target mapped for "${schemaName}"`);
  const doc = JSON.parse(
    readFileSync(resolve(SCHEMA_DIR, target.file), "utf8"),
  ) as Record<string, unknown>;

  let subSchema: unknown;
  if (target.target === "root") {
    subSchema = doc;
  } else if ("property" in target.target) {
    const props = doc.properties as Record<string, unknown> | undefined;
    subSchema = props?.[target.target.property];
    if (!subSchema) {
      throw new Error(
        `${target.file} has no properties.${target.target.property} for ${schemaName}`,
      );
    }
  } else {
    const props = doc.properties as Record<string, unknown> | undefined;
    const item = props?.[target.target.arrayOf];
    if (!item) {
      throw new Error(
        `${target.file} has no properties.${target.target.arrayOf} for ${schemaName}`,
      );
    }
    subSchema = { type: "array", items: item };
  }

  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validate = ajv.compile(subSchema as object);
  return {
    validate,
    errors: () => (validate.errors ?? null) as unknown[] | null,
    target,
  };
}
