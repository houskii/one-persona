/**
 * Minimal HTTP helpers on top of Node's built-in `http` module (no framework).
 * Keeps the dependency surface at zero: routing is done with a small typed
 * table in `server.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import { successEnvelope, type EnvelopeMeta } from "@one-persona/protocol";

import { ApiError } from "./errors.js";

export interface HttpContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  /** Path params matched from the route pattern. */
  params: Record<string, string>;
  /** Parsed query params (first value). */
  query: URLSearchParams;
}

const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024;

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendSuccess<T>(
  res: ServerResponse,
  data: T,
  extra: { status?: number; next_cursor?: string | null; meta?: Partial<EnvelopeMeta>; headers?: Record<string, string> } = {},
): void {
  const meta: EnvelopeMeta = {
    server_ts_ms: Date.now(),
    ...(extra.next_cursor !== undefined ? { next_cursor: extra.next_cursor } : {}),
    ...(extra.meta ?? {}),
  };
  sendJson(res, extra.status ?? 200, successEnvelope(data, meta), extra.headers ?? {});
}

export function noContent(res: ServerResponse, status = 204): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { "Cache-Control": "no-store" });
  res.end();
}

/** Read + JSON-parse the request body with a strict byte cap. */
export async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(ApiError.invalidRequest("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim() === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(ApiError.invalidRequest("request body must be valid JSON"));
      }
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      reject(ApiError.invalidRequest("request body read error"));
    });
  });
}

/** Read a body as a JSON object (rejects arrays/primitives). */
export async function readJsonObject(req: IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>> {
  const parsed = await readJsonBody(req, maxBytes);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw ApiError.invalidRequest("request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** Compile `/api/v1/approvals/:id/approve` into a RegExp + param names. */
export interface RouteSpec {
  method: string;
  pattern: string;
  regex: RegExp;
  keys: string[];
  /** When true, route does not require an authenticated principal. */
  public?: boolean;
}

export function compileRoute(method: string, pattern: string, isPublic = false): RouteSpec {
  const keys: string[] = [];
  const escaped = pattern
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return {
    method: method.toUpperCase(),
    pattern,
    regex: new RegExp(`^${escaped}/?$`),
    keys,
    ...(isPublic ? { public: true } : {}),
  };
}

export function matchRoute<R extends RouteSpec = RouteSpec>(
  routes: readonly R[],
  method: string,
  pathname: string,
): { route: R; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const m = route.regex.exec(pathname);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((key, i) => {
      params[key] = decodeURIComponent(m[i + 1] ?? "");
    });
    return { route, params };
  }
  return null;
}

/** First-value query helper. */
export function qs(query: URLSearchParams, key: string): string | undefined {
  const v = query.get(key);
  return v === null ? undefined : v;
}

/** Integer query helper with bounds. */
export function qsInt(query: URLSearchParams, key: string, opts: { min?: number; max?: number } = {}): number | undefined {
  const raw = query.get(key);
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw ApiError.invalidRequest(`${key} must be an integer`);
  if (opts.min !== undefined && n < opts.min) throw ApiError.invalidRequest(`${key} must be >= ${opts.min}`);
  if (opts.max !== undefined && n > opts.max) throw ApiError.invalidRequest(`${key} must be <= ${opts.max}`);
  return n;
}

export function qsBool(query: URLSearchParams, key: string): boolean | undefined {
  const raw = query.get(key);
  if (raw === null) return undefined;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw ApiError.invalidRequest(`${key} must be true or false`);
}

export function getHeader(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return v;
}
