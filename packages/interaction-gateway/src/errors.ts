/**
 * Gateway error taxonomy + envelope helpers.
 *
 * Every error surfaced over HTTP is an `ApiError` carrying one of
 * `GATEWAY_ERROR_CODES` plus an HTTP status. Upstream (op-contextd) raw error
 * bodies, stack traces, tokens and secrets are NEVER forwarded verbatim: a
 * `toErrorEnvelope` maps unknown errors to a generic `internal_error`.
 */
import {
  GATEWAY_ERROR_CODES,
  errorEnvelope,
  type EnvelopeError,
  type GatewayErrorCode,
} from "@one-persona/protocol";

export type { GatewayErrorCode, EnvelopeError };

export class ApiError extends Error {
  readonly status: number;
  readonly code: GatewayErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: GatewayErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static unauthorized(message = "authentication required", details?: Record<string, unknown>): ApiError {
    return new ApiError(401, GATEWAY_ERROR_CODES.unauthorized, message, details);
  }

  static forbidden(message = "forbidden"): ApiError {
    return new ApiError(403, GATEWAY_ERROR_CODES.forbidden, message);
  }

  static notFound(message = "not found"): ApiError {
    return new ApiError(404, GATEWAY_ERROR_CODES.notFound, message);
  }

  static invalidRequest(message = "invalid request", details?: Record<string, unknown>): ApiError {
    return new ApiError(400, GATEWAY_ERROR_CODES.invalidRequest, message, details);
  }

  static conflict(message = "conflict"): ApiError {
    return new ApiError(409, GATEWAY_ERROR_CODES.conflict, message);
  }

  static rateLimited(message = "rate limited"): ApiError {
    return new ApiError(429, GATEWAY_ERROR_CODES.rateLimited, message);
  }

  static internal(message = "internal error"): ApiError {
    return new ApiError(500, GATEWAY_ERROR_CODES.internalError, message);
  }
}

export function toEnvelopeError(err: unknown): { status: number; body: ReturnType<typeof errorEnvelope> } {
  if (err instanceof ApiError) {
    return {
      status: err.status,
      body: errorEnvelope({
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      }),
    };
  }
  // Unknown/upstream error: NEVER leak messages (could contain paths, tokens).
  return {
    status: 500,
    body: errorEnvelope({
      code: GATEWAY_ERROR_CODES.internalError,
      message: "internal error",
    }),
  };
}

/** Map an op-contextd JSON-RPC error code to an `ApiError` without leaking its message. */
export function mapUpstreamError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") {
    // JSON-RPC server error range: -32001 auth_required, -32002 permission_denied,
    // -32003 rate_limited, -32004 transient, -32005 target_mismatch, -32006 unimplemented,
    // -32007 ambiguous_write; -32602 invalid params; -32601 method not found.
    switch (code) {
      case -32001:
        return new ApiError(401, GATEWAY_ERROR_CODES.unauthorized, "upstream authentication required");
      case -32002:
        return new ApiError(403, GATEWAY_ERROR_CODES.forbidden, "policy denied");
      case -32003:
        return new ApiError(429, GATEWAY_ERROR_CODES.rateLimited, "rate limited");
      case -32602:
        return new ApiError(400, GATEWAY_ERROR_CODES.invalidRequest, "invalid request parameters");
      case -32601:
        return new ApiError(404, GATEWAY_ERROR_CODES.notFound, "not found");
      default:
        // Everything else (including upstream internal error text) stays opaque.
        return new ApiError(502, GATEWAY_ERROR_CODES.internalError, "upstream gateway error");
    }
  }
  return new ApiError(502, GATEWAY_ERROR_CODES.internalError, "upstream gateway unavailable");
}
