/**
 * Global addressing for One Persona v2.
 *
 * URN format (Context Read Protocol v1, §2.2):
 *   op://<source_id>/<entity>/<native_id>
 *
 * - `source_id` identifies a logical source (e.g. `demo-im`, `wechat`, `memory-local`, `github`),
 *   never a driver implementation name.
 * - `entity` is the entity kind: `conversation`, `message`, `actor`, `item`, `event`, ...
 * - `native_id` is the identifier assigned by the source.
 */

export const URN_SCHEME = "op" as const;

/**
 * Source segment: lowercase alphanumeric start, then `[a-z0-9._-]` (max 64 chars).
 * Rejects path separators, scheme prefixes, whitespace and percent-encoded tricks.
 */
const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Entity segment: lowercase word (`conversation`, `message`, `actor`, `item`, ...). */
const ENTITY_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

/** Native id: everything up to end, no separators, spaces, control chars or `%`. */
const NATIVE_ID_PATTERN = /^[^\s/%?#]+$/;

/** Full URN pattern as a reusable RegExp with named groups. Not anchored: use `^...$`. */
export const URN_REGEX =
  /^op:\/\/(?<source_id>[a-z0-9][a-z0-9._-]{0,63})\/(?<entity>[a-z][a-z0-9_]{0,31})\/(?<native_id>[^\s/%?#]+)$/;

export interface UrnParts {
  /** Logical source id, e.g. `wechat`. */
  source_id: string;
  /** Entity kind, e.g. `message`. */
  entity: string;
  /** Source-native identifier. */
  native_id: string;
}

/** Returns true when `value` is a well-formed `op://` URN. */
export function isValidUrn(value: unknown): value is string {
  return typeof value === "string" && URN_REGEX.test(value);
}

/**
 * Build a URN from its parts. Throws `URNError` when any segment is invalid so that
 * malformed URNs can never be constructed accidentally.
 */
export function makeUrn(parts: UrnParts | string, entity?: string, nativeId?: string): string {
  const parsed: UrnParts =
    typeof parts === "string"
      ? { source_id: parts, entity: entity ?? "", native_id: nativeId ?? "" }
      : parts;
  const { source_id, entity: entityKind, native_id } = parsed;
  if (!SOURCE_ID_PATTERN.test(source_id)) {
    throw new UrnError(`invalid source_id: ${JSON.stringify(source_id)}`);
  }
  if (!ENTITY_PATTERN.test(entityKind)) {
    throw new UrnError(`invalid entity: ${JSON.stringify(entityKind)}`);
  }
  if (!NATIVE_ID_PATTERN.test(native_id)) {
    throw new UrnError(`invalid native_id: ${JSON.stringify(native_id)}`);
  }
  return `${URN_SCHEME}://${source_id}/${entityKind}/${native_id}`;
}

/**
 * Parse a URN into its three segments. Throws `UrnError` for malformed input.
 * A URN that starts with another scheme (e.g. `http://`) is always rejected.
 */
export function parseUrn(urn: string): UrnParts {
  const match = URN_REGEX.exec(urn);
  if (!match || !match.groups) {
    throw new UrnError(`malformed URN: ${JSON.stringify(urn)}`);
  }
  const { source_id, entity, native_id } = match.groups;
  return { source_id: source_id!, entity: entity!, native_id: native_id! };
}

/** Error thrown by `parseUrn` / `makeUrn`; carries a stable `code`. */
export class UrnError extends Error {
  readonly code: "INVALID_URN";
  constructor(message: string) {
    super(message);
    this.name = "UrnError";
    this.code = "INVALID_URN";
  }
}

/** Convenience helper for the common `op://<source>/conversation/<native>` shape. */
export function conversationUrn(sourceId: string, nativeId: string): string {
  return makeUrn({ source_id: sourceId, entity: "conversation", native_id: nativeId });
}

/** Convenience helper for the common `op://<source>/message/<native>` shape. */
export function messageUrn(sourceId: string, nativeId: string): string {
  return makeUrn({ source_id: sourceId, entity: "message", native_id: nativeId });
}
