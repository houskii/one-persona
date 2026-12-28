// Run after pnpm build. No implicit profile discovery or overwriting current settings.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { dashboardRule, validateAmaConfig } from "../packages/orchestration/dist/index.js";

const [, , file, stateDir, apply] = process.argv;
if (!file || !stateDir || (apply && apply !== "--apply")) throw Error("Usage: node bin/import-legacy-rules.mjs <legacy-ama.json> <orchestration-dir> [--apply]");
const legacy = JSON.parse(readFileSync(file,"utf8"));
if (legacy.sender_policy !== "self_only" || legacy.chat_scope !== "all") {
  throw Error("Review sender and chat restrictions before migrating this profile.");
}
const rules = legacy.rules.map(r => {
  const type = r.steps?.[0]?.type;
  if (r.steps?.length !== 1 || !["agent","mr_status","mr_approve"].includes(type)) {
    throw Error("This workflow requires manual conversion. No rules were written.");
  }
  return {
    id:r.id, name:r.name, trigger_prefix:r.trigger, harness:r.harness, model:r.model,
    enabled:r.enabled, listen_self:true, post_reply:false, mode:type==="agent"?"reply":type,
    system_prompt:[r.persona_prompt,r.system_prompt].filter(Boolean).join("\n"),
    context_messages:r.context_messages, timeout_seconds:r.timeout || undefined,
    reply_prefix:r.reply_prefix, reply_suffix:r.reply_suffix,
    max_per_hour:legacy.max_per_hour, max_chars:legacy.max_reply_chars,
    conversation_urns:r.chats.map(id => "op://lark/conversation/" + id),
  };
});
const config = validateAmaConfig({enabled:false,reply_limit:200,rules});
const auto = legacy.auto_rules.map(r => {
  if (r.scene !== "private" || !["fixed","smart"].includes(r.mode) || !["brief","full"].includes(r.response) || r.model) {
    throw Error("Unsupported legacy auto-reply mode. No rules were written.");
  }
  return dashboardRule({
    id:r.id, name:r.name, scope:r.scope, senders:r.senders.map(String), chats:r.chats.map(String),
    conversation:"", keyword:"", enabled:r.enabled, mode:r.mode==="fixed"?"template":"agent",
    text:r.mode==="fixed"?r.fixed_text:r.system_prompt, context:r.context_messages, cooldown:r.cooldown,
    delay:r.reply_delay ?? 300, suffix:r.reply_suffix, brief:r.response==="brief", agent:r.harness,
  });
});
const files = [
  ["ama.json",{version:1,updated_at_ms:Date.now(), ...config,runs:[]}],
  ["auto-reply-dashboard.json",{items:auto,enabled:false,revision:1,limit:legacy.auto_max_per_hour,effectiveAt:Date.now()}],
];
if (files.some(([name])=>existsSync(join(stateDir,name)))) throw Error("Destination already configured. No files changed.");
if (apply) {
  mkdirSync(stateDir,{recursive:true,mode:0o700});
  for (const [name,value] of files) writeFileSync(join(stateDir,name), JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
}
console.log({apply:Boolean(apply),commands:config.rules.length,auto:auto.length,enabled:false,post_reply:false});
