import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JSON_RPC_ERROR_CODES } from "@one-persona/protocol";
import { PluginRpcError } from "@one-persona/plugin-sdk";

const helper = fileURLToPath(new URL("../assets/im-shadow-action.py", import.meta.url));

function invalid(message: string): never {
  throw new PluginRpcError(JSON_RPC_ERROR_CODES.invalidParams, message);
}

function nativeId(value: unknown, type: "conversation" | "message") {
  const prefix = "op://lark/" + type + "/";
  if (typeof value !== "string" || !value.startsWith(prefix) || !/^[1-9]\d{0,23}$/.test(value.slice(prefix.length))) {
    return invalid("Invalid lark " + type + " target");
  }
  return value.slice(prefix.length);
}

export interface ShadowParams {
  name: string;
  args: Record<string, unknown>;
  idempotency_key: string;
  approval_id?: string;
}

export function shadowRequest({ name, args, idempotency_key, approval_id }: ShadowParams) {
  if (!approval_id || !idempotency_key) return invalid("Approval record and request ID required");
  const chat = nativeId(args.conversation_urn, "conversation");
  const base = { action: name, chat, request: idempotency_key };
  if (name === "mark_read") {
    if (args.manual !== true || !Number.isSafeInteger(args.position) || Number(args.position) < 0) {
      return invalid("Explicit mark_read and a valid position are required");
    }
    return { ...base, position: args.position };
  }
  if (name === "react") {
    if (typeof args.emoji !== "string" || !args.emoji) return invalid("Missing emoji");
    return { ...base, parent: nativeId(args.message_urn, "message"), emoji: args.emoji };
  }
  if (typeof args.text !== "string" || !args.text.trim()) return invalid("Missing message text");
  if (name === "send_message") return { ...base, text: args.text };
  if (name !== "reply_message") return invalid("Unknown action");
  const parent = nativeId(args.reply_to_message_urn, "message");
  const root = nativeId(args.root_message_urn ?? args.reply_to_message_urn, "message");
  return { ...base, parent, root, text: args.text };
}

export async function executeShadow(python: string, moduleDir: string, cookie: string, params: ShadowParams) {
  const request = shadowRequest(params);
  return new Promise<{ outcome: string; driver_ref: string }>((resolve, reject) => {
    const child = execFile(python, ["-I", "-B", helper, moduleDir, cookie], {
      timeout: 12_000, maxBuffer: 4096, encoding: "utf8",
    }, (err, stdout) => {
      const result = stdout.trim();
      if (err || (result !== "accepted" && result !== "rejected")) {
        // Never expose stderr or re-submit a request that may have been delivered.
        reject(new PluginRpcError(JSON_RPC_ERROR_CODES.plugin.ambiguousWrite, "im-shadow operation not confirmed"));
        return;
      }
      resolve({ outcome: result === "accepted" ? "accepted" : "failed", driver_ref: "im-shadow:" + params.idempotency_key });
    });
    child.stdin?.on("error", () => { /* exit callback resolves the outcome */ });
    child.stdin?.end(JSON.stringify(request));
  });
}
