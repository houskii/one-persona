import { useEffect, useState } from "react";
import { api, apiRequest } from "../api/client";
import type { Conversation } from "../api/types";

interface Rule {
  name?: string;
  scope?: "include" | "exclude" | "all";
  senders?: string[];
  chats?: string[];
  agent?: "codex" | "llm-api";
  context?: number;
  cooldown?: number;
  delay?: number;
  suffix?: string;
  brief?: boolean;
  id: string;
  conversation: string;
  keyword: string;
  mentionOnly?: boolean;
  mode: "template" | "agent";
  text: string;
  enabled: boolean;
}
interface Config {
  items: Rule[];
  revision: number;
  enabled: boolean;
  limit: number;
}
const path = "/api/v1/auto-reply/config";

export function AutoReplyPanel({ onToast }: { onToast: (s: string) => void }) {
  const [config, setConfig] = useState<Config>();
  const [chats, setChats] = useState<Conversation[]>([]);
  const [selected, select] = useState("");
  const [kind, setKind] = useState("dm");
  const [error, setError] = useState("");
  const [agents, setAgents] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    api.amaHarnesses().then(data => {
      if (current) setAgents(data.items.filter(a => ["llm-api","codex"].includes(a.id) && a.available).map(a=>a.id));
    }).catch(() => { /* unconfigured instances offer fixed templates only */ });
    apiRequest<Config>(path).then(data => {
      if (current) setConfig(data);
    }).catch(() => { if (current) setError("无法读取自动回复配置，请刷新重试。"); });
    api.conversations({ source_id: "lark", limit: 200 }).then(page => {
      if (current) setChats(page.items.filter(c => c.source_id === "lark" && c.capabilities?.can_write
        && ["confirm", "whitelist"].includes(c.capabilities.write_mode)));
    }).catch(() => { if (current) setError("暂时无法加载飞书会话。"); });
    return () => { current = false; };
  }, []);

  if (!config) return <p className="settings-helper" role={error ? "alert" : "status"}>{error || "正在读取配置…"}</p>;
  const { items, enabled, limit } = config;
  const title = (r: Rule) => r.name || (r.scope ? "私聊策略" : "") || chats.find(c => c.urn === r.conversation)?.title || r.conversation.split("/").pop() || "待选择会话";
  const rule = items.find(r => r.id === selected);
  const valid = items.every(r => (r.scope ? (r.scope === "all" || r.chats?.length || r.senders?.length) : r.conversation && (r.mentionOnly || r.keyword.trim())) && r.text.trim());
  const update = (patch: Partial<Rule>) => setConfig({ ...config, items: items.map(r => r === rule ? { ...r, ...patch } : r) });
  const add = (type: string) => {
    const id = crypto.randomUUID();
    setConfig({ ...config, items: [...items, {id, ...(type === "group" ? {mentionOnly:true} : {}), enabled: false, conversation: "", keyword: "", mode: "template", text: ""}] });
    select(id);
    setKind(type);
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const saved = await apiRequest<Config>(path, { method: "PATCH", body: config });
      setConfig(saved);
      onToast(saved.enabled ? "自动回复策略已保存，总开关已开启。" : "策略已保存，自动回复已关闭。");
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败，请刷新重试。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section id="auto-view" className="settings-view">
      <fieldset id="auto-fields" className="settings-fields" disabled={busy}>
        <div className="ama-dual-islands">
          <aside className="ama-rail-island" aria-label="自动回复规则列表">
            <div className="ama-rail-top">
              <div className="ama-rail-title-row">
                <div className="ama-rail-title-group"><h2>自动回复</h2><span className="ama-count-pill num">{items.filter(r => r.enabled).length} / {items.length}</span></div>
                <label className="ama-toggle is-ok"><input type="checkbox" aria-label="开启自动回复" checked={enabled} onChange={e => setConfig({ ...config, enabled: e.target.checked })}/></label>
              </div>
              <label className="auto-limit-row">每小时最多处理<input className="workbench-input" type="number" min={1} max={3600} value={limit || ""} onChange={e => setConfig({ ...config, limit: Number(e.target.value) })}/></label>
              <p className="settings-helper">仅限飞书，保存后生效。每条消息只匹配第一条启用的规则。</p>
            </div>
            <div className="ama-rule-list">
              {items.map(r => <button key={r.id} className="ama-rule" aria-pressed={r === rule} onClick={() => {
                select(r.id);
                setKind(r.mentionOnly || ["channel","group"].includes(chats.find(c => c.urn === r.conversation)?.kind ?? "") ? "group" : "dm");
              }}>
                <span className="ama-rule-top"><span className="ama-rule-name">{title(r)}</span><span className={r.enabled ? "ama-rule-dot on" : "ama-rule-dot"}/></span>
                <span className="ama-rule-meta">{r.scope ? "私聊 · " + ({include:"仅指定对象",exclude:"排除指定对象",all:"全部"})[r.scope] : r.mentionOnly ? "@我 " + r.keyword : r.keyword || "待填写关键词"}</span>
              </button>)}
            </div>
            <div className="ama-rail-foot-split">
              <button className="workbench-action" disabled={!valid} onClick={() => add("group")}>+ 群聊 @我</button>
              <button className="workbench-action" disabled={!valid} onClick={() => add("dm")}>+ 私聊</button>
            </div>
            {error && <p className="wb-login-error" role="alert">{error}</p>}
            <button className="workbench-action primary auto-save" disabled={!valid || !Number.isInteger(limit) || limit < 1 || limit > 3600} onClick={save}>保存策略</button>
          </aside>
          <div className="ama-workspace-island">
            {!rule ? <div className="auto-empty-state"><div className="auto-empty-card">
              <h3>{items.length ? "选择要编辑的规则" : "还没有自动回复规则"}</h3>
              <p>私聊按关键词匹配。群聊默认只响应直接 @你的消息。匹配后按当前外发策略处理，白名单可能直接发送。</p>
              <div className="workbench-actions">
                <button className="workbench-action primary" onClick={() => add("dm")}>+ 新建私聊规则</button>
                <button className="workbench-action" onClick={() => add("group")}>+ 新建群聊 @我</button>
              </div>
            </div></div> : <div id="auto-editor">
              <header className="ama-ws-head">
                <div className="ama-ws-ident"><span className="ama-trigger-badge">{kind === "group" ? "群聊" : "私聊"}</span><strong className="ama-editor-title">{title(rule)}</strong></div>
                <div className="ama-ws-actions">
                  <label className="ama-toggle is-ok"><input type="checkbox" aria-label="启用本规则" checked={rule.enabled} onChange={e => update({enabled: e.target.checked})}/></label>
                  <button className="workbench-action" onClick={() => { setConfig({...config, items: items.filter(r => r !== rule)}); select(""); }}>移除规则</button>
                </div>
              </header>
              <div className="ama-ws-body">
                <div className="ama-core-card auto-editor-fields">
                  <label className="settings-field">策略名称<input className="workbench-input" value={rule.name ?? ""} onChange={e=>update({name:e.target.value})}/></label>
                  {kind === "dm" && <label className="settings-field">适用范围<select className="workbench-input" value={rule.scope ?? "single"}
                    onChange={e=>update({scope:e.target.value==="single"?undefined:e.target.value as Rule["scope"],conversation:"",enabled:false,senders:rule.senders??[],chats:rule.chats??[]})}>
                    <option value="single">指定会话</option><option value="include">仅指定对象</option><option value="exclude">排除指定对象</option><option value="all">全部私聊</option>
                  </select></label>}
                  {rule.scope && rule.scope !== "all" && (["senders","chats"] as const).map(k=><label key={k} className="settings-field">
                    {rule.scope==="exclude"?"排除":"包含"}{k==="senders"?"用户":"会话"} ID（每行一个）
                    <textarea className="workbench-input" value={rule[k]?.join("\n") ?? ""} onChange={e=>update({[k]:e.target.value.split("\n"),enabled:false})}
                      onBlur={()=>update({[k]:rule[k]?.map(x=>x.trim()).filter(Boolean)})}/></label>)}
                  {!rule.scope && <label className="settings-field">指定会话<select className="workbench-input" value={rule.conversation} onChange={e => update({conversation: e.target.value, enabled: false})}>
                    <option value="">请选择最近的飞书会话</option>
                    {rule.conversation && !chats.some(c => c.urn === rule.conversation) && <option value={rule.conversation}>{title(rule)}</option>}
                    {chats.filter(c => c.kind === kind || (kind === "group" && c.kind === "channel")).map(c => <option key={c.urn} value={c.urn}>{c.title} · {c.native_id}</option>)}
                  </select></label>}
                  {kind === "group" && <label className="ama-toggle is-ok">
                    <input type="checkbox" checked={!!rule.mentionOnly} onChange={e => update({mentionOnly:e.target.checked, enabled:false})}/>仅在群聊直接 @我时触发
                  </label>}
                  <label className="settings-field">触发关键词{rule.mentionOnly || rule.scope ? "（可选）" : ""}<input className="workbench-input" maxLength={120} value={rule.keyword} onChange={e => update({keyword:e.target.value})}/></label>
                  <label className="settings-field">回复方式<select className="workbench-input" value={rule.mode} onChange={e => update({mode:e.target.value === "agent" ? "agent" : "template",agent:agents.includes("llm-api")?"llm-api":"codex",text:"",enabled:false})}>
                    <option value="template">固定内容</option><option value="agent" disabled={!agents.length}>{agents.length ? "AI 生成" : "AI 生成（引擎不可用）"}</option>
                  </select></label>
                  {rule.mode === "agent" && <>
                    <label className="settings-field">执行引擎<select className="workbench-input" value={rule.agent ?? "llm-api"} onChange={e=>update({agent:e.target.value as Rule["agent"],enabled:false})}>
                      {["llm-api","codex"].map(a=><option key={a} value={a} disabled={!agents.includes(a)}>{a}{agents.includes(a)?"":" · 不可用"}</option>)}
                    </select></label>
                    <label><input type="checkbox" checked={!!rule.brief} onChange={e=>update({brief:e.target.checked})}/> 简短回复</label>
                  </>}
                  <div className="wb-form-row">{(["context","cooldown","delay"] as const).map(k=><label key={k} className="settings-field">
                    {({context:"上下文条数",cooldown:"冷却时间（秒）",delay:"等待本人回复（秒）"})[k]}
                    <input className="workbench-input" type="number" min={0} max={k==="context"?60:86400} value={rule[k] ?? (k==="context"?20:0)}
                      onChange={e=>update({[k]:Number(e.target.value)})}/></label>)}</div>
                  <label className="settings-field">回复后缀<input className="workbench-input" value={rule.suffix ?? ""} onChange={e=>update({suffix:e.target.value})}/></label>
                  <label className="settings-field">{rule.mode === "agent" ? "给 AI 的指令" : "回复内容"}<textarea className="workbench-input" maxLength={4000} rows={5} value={rule.text} onChange={e => update({text:e.target.value})}/></label>
                  <p className="settings-helper">{rule.scope ? "只处理最近 200 个会话中符合范围的私聊。未填关键词时匹配普通文本。" : rule.mentionOnly ? "仅识别直接 @我，排除 @所有人 和同名文字。" : "包含关键词即触发，无需 @我。"}启用规则和总开关后，按外发策略执行，白名单可能直接发送。</p>
                </div>
              </div>
            </div>}
          </div>
        </div>
      </fieldset>
    </section>
  );
}
