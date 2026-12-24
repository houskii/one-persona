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
  ReadMediaFetchRequest: {
    file: "context-read.schema.json",
    target: { property: "ReadMediaFetchRequest" },
  },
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

  // The exported schema now uses `$ref` into root `$defs` (zod `reused: "ref"`),
  // so sub-schemas must be compiled as JSON pointers into the *whole* registered
  // document — compiling a detached sub-schema loses access to `$defs`.
  const rootId = `urn:one-persona:conformance:${target.file}:${schemaName}`;
  const docWithId: Record<string, unknown> = { ...doc, $id: rootId };
  // The document-level `properties` map is the named-schema registry; a named
  // schema is the pointer `<rootId>#/properties/<Name>`.
  let pointer: string;
  if (target.target === "root") {
    pointer = rootId;
  } else if ("property" in target.target) {
    const props = doc.properties as Record<string, unknown> | undefined;
    if (!props?.[target.target.property]) {
      throw new Error(
        `${target.file} has no properties.${target.target.property} for ${schemaName}`,
      );
    }
    pointer = `${rootId}#/properties/${target.target.property}`;
  } else {
    const props = doc.properties as Record<string, unknown> | undefined;
    if (!props?.[target.target.arrayOf]) {
      throw new Error(
        `${target.file} has no properties.${target.target.arrayOf} for ${schemaName}`,
      );
    }
    // `arrayOf:<Name>` means "a JSON array whose items match properties.<Name>".
    // Register a synthetic array schema on the document (so its `$ref`s into
    // `$defs` still resolve) and point at it.
    const defs = { ...(docWithId.$defs as Record<string, unknown> | undefined) };
    const key = `__arrayOf_${target.target.arrayOf}`;
    defs[key] = { type: "array", items: { $ref: `#/properties/${target.target.arrayOf}` } };
    docWithId.$defs = defs;
    pointer = `${rootId}#/$defs/${key}`;
  }

  const ajv = new Ajv2020({ strict: false, allErrors: true });
  ajv.addSchema(docWithId);
  const validate = ajv.getSchema(pointer);
  if (!validate) {
    throw new Error(`Ajv could not compile ${pointer} for ${schemaName}`);
  }
  return {
    validate: (value: unknown) => validate(value) === true,
    errors: () => (validate.errors ?? null) as unknown[] | null,
    target,
  };
}
