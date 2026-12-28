/**
 * HTTP LLM adapter: OpenAI-compatible `/chat/completions` client.
 *
 * - Injectable `fetch` for tests (never touches the network in unit tests).
 * - Configurable `baseUrl`, `apiKey`, `model`, `timeoutMs`.
 * - Honors `AbortSignal` + timeout; aborts the in-flight HTTP request.
 * - The API key is NEVER logged and NEVER included in thrown error messages.
 */
import { AgentRunError, type AgentAdapter, type AgentDescriptor, type AgentRunOptions, type AgentRunResult, type AgentTask } from "./types.js";

export interface LlmApiConfig {
  id?: string;
  /** Base URL, e.g. `https://api.openai.com/v1` (no trailing slash needed). */
  baseUrl: string;
  /** API key; sent as `Authorization: Bearer <key>`. Never logged. */
  apiKey?: string;
  /** Model name. */
  model: string;
  /** Request timeout (ms), default 60_000. */
  timeoutMs?: number;
  /** Optional default headers. */
  headers?: Record<string, string>;
  /** Injectable fetch implementation. */
  fetch?: typeof fetch;
  /** Optional extra request body fields (temperature, max_tokens, ...). */
  extraBody?: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 60_000;

interface ChatCompletionChoice {
  message?: { role?: string; content?: string | null };
  finish_reason?: string;
}
interface ChatCompletionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}
interface ChatCompletionResponse {
  id?: string;
  model?: string;
  choices?: ChatCompletionChoice[];
  usage?: ChatCompletionUsage;
}

/** Redact any occurrence of the API key from a string. */
export function redactSecret(text: string, secret?: string): string {
  if (!secret || secret.length === 0) return text;
  if (!text.includes(secret)) return text;
  return text.split(secret).join("***");
}

export class LlmApiAdapter implements AgentAdapter {
  readonly id: string;
  readonly kind = "http" as const;
  readonly descriptor: AgentDescriptor;
  private readonly config: LlmApiConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly explicitlyConfigured: boolean;

  constructor(config: LlmApiConfig) {
    if (!config.baseUrl) throw new TypeError("LlmApiAdapter requires baseUrl");
    if (!config.model) throw new TypeError("LlmApiAdapter requires model");
    this.config = config;
    this.id = config.id ?? "llm-api";
    this.explicitlyConfigured = config.fetch !== undefined || Boolean(config.apiKey);
    this.descriptor = { id: this.id, kind: "http", label: `LLM API (${config.model})`, implemented: true };
    this.fetchImpl = config.fetch ?? globalThis.fetch;
  }

  /**
   * Available only when genuinely configured (an API key or an injected fetch)
   * so a bare env-var default does not get picked over a real CLI adapter.
   */
  async isAvailable(): Promise<boolean> {
    return (
      this.explicitlyConfigured &&
      typeof this.fetchImpl === "function" &&
      this.config.baseUrl.length > 0 &&
      this.config.model.length > 0
    );
  }

  async run(task: AgentTask, opts: AgentRunOptions): Promise<AgentRunResult> {
    const startMs = Date.now();
    const timeoutMs = opts.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (opts.signal?.aborted) {
      throw new AgentRunError("agent run cancelled before start", "cancelled");
    }

    const url = `${this.config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const messages: Array<{ role: string; content: string }> = [];
    if (task.system) messages.push({ role: "system", content: task.system });
    messages.push({ role: "user", content: task.prompt });

    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(this.config.headers ?? {}),
    };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: task.model || this.config.model,
            messages,
            ...(this.config.extraBody ?? {}),
          }),
          signal: controller.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) {
          throw new AgentRunError("agent run cancelled", "cancelled");
        }
        if (timedOut) {
          throw new AgentRunError(`llm-api timed out after ${timeoutMs}ms`, "timed_out");
        }
        const message = redactSecret(
          `llm-api request failed: ${(err as Error)?.message ?? "unknown error"}`,
          this.config.apiKey,
        );
        throw new AgentRunError(message, "failed");
      }

      const rawBody = await response.text().catch(() => "");
      if (!response.ok) {
        // Never echo the raw response body or the API key back to callers.
        const message = redactSecret(
          `llm-api HTTP ${response.status} (${rawBody.length} bytes response)`,
          this.config.apiKey,
        );
        throw new AgentRunError(message, "failed", { exitCode: response.status });
      }

      let parsed: ChatCompletionResponse;
      try {
        parsed = JSON.parse(rawBody) as ChatCompletionResponse;
      } catch {
        throw new AgentRunError("llm-api returned malformed JSON", "failed", { exitCode: response.status });
      }
      const content = parsed.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw new AgentRunError("llm-api response missing choices[0].message.content", "failed");
      }
      const elapsedMs = Date.now() - startMs;
      return {
        runId: typeof opts.metadata?.runId === "string" ? opts.metadata.runId : `llm_${startMs}`,
        agentId: this.id,
        status: "completed" as const,
        output: content,
        exitCode: response.status,
        inputTokens: parsed.usage?.prompt_tokens,
        outputTokens: parsed.usage?.completion_tokens,
        model: parsed.model ?? this.config.model,
        elapsedMs,
        outputBytes: Buffer.byteLength(content, "utf8"),
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
}
