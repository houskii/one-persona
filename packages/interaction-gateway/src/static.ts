/**
 * Static asset hosting hook for Phase 5's `apps/web` build output.
 *
 * - Resolves requests under `staticDir` with a strict `path.resolve` +
 *   prefix guard so `../../etc/passwd` (or encoded variants) can never escape.
 * - Symlink guard: once the target exists, its `realpath` must stay inside the
 *   `realpath` of `staticDir`; a symlink pointing outside is rejected 403.
 * - SPA fallback: non-`/api/*` GET requests without a matching file return
 *   `index.html` (when present).
 */
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

import type { IncomingMessage, ServerResponse } from "node:http";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

function deny(res: ServerResponse, status: number, message: string): void {
  const body = JSON.stringify({ ok: false, error: { code: status === 400 ? "invalid_request" : "forbidden", message } });
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Handle a non-API GET/HEAD request against `staticDir`. Returns true when a
 * response was written. Never serves `..` traversal, NUL, or encoded escapes.
 */
export function serveStatic(
  staticDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  rawUrl: string = pathname,
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const root = resolve(staticDir);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    deny(res, 400, "malformed path");
    return true;
  }
  // Reject NUL bytes and any raw `..` segment (including URL-encoded `%2e%2e`
  // that survived the WHATWG URL parser) before resolution.
  if (decoded.includes("\0")) {
    deny(res, 400, "malformed path");
    return true;
  }
  const rawPath = (rawUrl.split("?")[0] ?? "").toLowerCase();
  if (rawPath.includes("%2e") || rawPath.includes("%2f") || rawPath.includes("%5c") || rawPath.includes("\\")) {
    deny(res, 400, "malformed path");
    return true;
  }
  const relative = decoded.replace(/^\/+/, "");
  const candidate = resolve(root, relative);
  // Prefix guard: candidate must be root itself or strictly under root.
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    deny(res, 403, "path traversal denied");
    return true;
  }
  // Also reject if any segment in the *request* was `..` (belt and braces).
  if (decoded.split("/").some((seg) => seg === ".." || seg === ".")) {
    deny(res, 403, "path traversal denied");
    return true;
  }

  const realRoot = safeRealpath(root);
  if (!realRoot) {
    deny(res, 404, "not found");
    return true;
  }

  let target = candidate;
  let stat = existsSync(target) ? statSync(target) : null;
  if (stat && stat.isDirectory()) {
    const indexPath = resolve(target, "index.html");
    if (indexPath.startsWith(root + sep) && existsSync(indexPath)) {
      target = indexPath;
      stat = statSync(indexPath);
    } else {
      stat = null;
    }
  }
  if (!stat || !stat.isFile()) {
    // SPA fallback to index.html for non-API client routes.
    const index = resolve(root, "index.html");
    if (!existsSync(index)) {
      deny(res, 404, "not found");
      return true;
    }
    target = index;
    stat = statSync(index);
  }
  // Symlink traversal guard: the REAL path of the target must stay inside the
  // REAL path of the static root (a symlink inside staticDir pointing outside
  // must not leak files from elsewhere on disk).
  const realTarget = safeRealpath(target);
  if (!realTarget || !(realTarget === realRoot || realTarget.startsWith(realRoot + sep))) {
    deny(res, 403, "forbidden");
    return true;
  }
  const contentType = MIME[extname(target).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Cache-Control": target.endsWith("index.html") ? "no-cache" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  const stream = createReadStream(target);
  stream.on("error", () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
  return true;
}

/** realpathSync that returns null instead of throwing (missing file, etc.). */
function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
