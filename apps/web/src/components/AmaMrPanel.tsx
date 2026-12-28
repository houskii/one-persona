/**
 * AMA & MR Review panel (Phase 6C) — mounted inside Approvals & Autopilot.
 *
 *  - Toggle AMA enabled (PATCH /ama/config requires context:read + action:policy).
 *  - Inspect / add / remove AMA trigger rules.
 *  - View detected harnesses and recent runs (Stop button for running runs).
 *  - MR Status / Preview quick-check form: read-only preview by default; an
 *    explicit confirmation checkbox is required to run `mr_approve`.
 *
 * ZERO raw-HTML injection: all text is rendered as React text.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { RunHistory } from "./RunHistory";
import { api } from "../api/client";
import { copy } from "../lib/copy";
import type { AmaConfig, AmaHarnessInfo, AmaRule, AmaRuleMode, AmaRunRecord, MrReviewResult } from "../api/types";

export interface AmaMrPanelProps {
  history?: boolean;
  refreshTick: number;
  onToast: (message: string) => void;
}

interface RuleDraft {
  steps?: AmaRule["steps"];
  model?: string;
  timeout_seconds?: number;
  reply_prefix?: string;
  reply_suffix?: string;
  id: string;
  name: string;
  trigger_prefix: string;
  harness: string;
  mode: AmaRuleMode;
  listen_self?: boolean;
  post_reply?: boolean;
  system_prompt?: string;
  conversation_urns?: string[];
  max_chars?: number;
  context_messages?: number;
  max_per_hour?: number;
}

const EMPTY_DRAFT: RuleDraft = { id: "", name: "", trigger_prefix: "/ama", harness: "llm-api", mode: "reply", listen_self: true, post_reply: false };

export function AmaMrPanel({ history, refreshTick, onToast }: AmaMrPanelProps) {
  const [config, setConfig] = useState<AmaConfig | null>(null);
  const [harnesses, setHarnesses] = useState<AmaHarnessInfo[]>([]);
  const [runs, setRuns] = useState<AmaRunRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<RuleDraft>(EMPTY_DRAFT);

  const [chats, setChats] = useState<Array<{urn: string; title: string}>>([]);
  useEffect(() => {
    if (history) return;
    let active = true;
    void api.conversations({limit: 200}).then(page => {
      if (active) setChats(page.items);
    }).catch(() => {});
    return () => { active = false; };
  }, [history]);
  const [editing, setEditing] = useState("");
  const existing = config?.rules.find(r => r.id === editing);
  const request = useRef(0);
  const startNew = () => {
    setEditing("");
    setDraft(EMPTY_DRAFT);
    setError(null);
  };
  const [mrQuery, setMrQuery] = useState("");
  const [mrConfirm, setMrConfirm] = useState(false);
  const [mrBusy, setMrBusy] = useState(false);
  const [mrResult, setMrResult] = useState<MrReviewResult | null>(null);
  const [mrError, setMrError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const id = ++request.current;
    try {
      const [cfg, hs, rs] = await Promise.all([
        api.amaConfig(),
        api.amaHarnesses().catch(() => ({ items: [] as AmaHarnessInfo[] })),
        api.amaRuns(20).catch(() => ({ items: [] as AmaRunRecord[] })),
      ]);
      if (request.current !== id) return;
      setConfig(cfg);
      setHarnesses(hs.items ?? []);
      setRuns(rs.items ?? []);
      setError(null);
    } catch (err) {
      if (id === request.current) setError(err instanceof Error ? err.message : copy.amaLoadFailed);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const saveRules = async (rules: AmaRule[]) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateAmaConfig({ rules });
      request.current++;
      setConfig(updated);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaUpdateFailed);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async () => {
    if (!config) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateAmaConfig({ enabled: !config.enabled });
      request.current++;
      setConfig(updated);
      onToast(updated.enabled ? copy.amaToggledOn : copy.amaToggledOff);
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaStatusFailed);
    } finally {
      setBusy(false);
    }
  };

  const addRule = async () => {
    if (!config) return;
    const id = draft.id.trim() || `rule_${Date.now().toString(36)}`;
    const name = draft.name.trim() || id;
    const trigger = draft.trigger_prefix.trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
      setError(copy.amaRuleIdError);
      return;
    }
    if (trigger === "" || /\s/.test(trigger)) {
      setError(copy.amaTriggerError);
      return;
    }
    if (editing && !existing) { setError("规则已被移除，请重新选择。"); return; }
    const rule: AmaRule = {
      ...existing,
      steps: draft.mode === "reply" ? draft.steps : undefined,
      model: draft.model,
      timeout_seconds: draft.timeout_seconds,
      reply_prefix: draft.reply_prefix,
      reply_suffix: draft.reply_suffix,
      id,
      name,
      enabled: existing?.enabled ?? true,
      listen_self: draft.listen_self === true,
      post_reply: draft.post_reply === true,
      system_prompt: draft.system_prompt ?? "",
      conversation_urns: draft.conversation_urns ?? [],
      max_chars: draft.max_chars ?? 3000,
      context_messages: draft.context_messages ?? 20,
      max_per_hour: draft.max_per_hour ?? 30,
      trigger_prefix: trigger,
      harness: draft.harness.trim() || "llm-api",
      mode: draft.mode,
    };
    if (!editing && config.rules.some((r) => r.id === id)) {
      setError(`${copy.amaRuleExists}（${id}）`);
      return;
    }
    const next = editing ? config.rules.map(r => r.id === editing ? rule : r) : [...config.rules, rule];
    if (await saveRules(next)) {
      setEditing(id);
      setDraft(rule);
      onToast(rule.enabled ? "已保存唤醒词" : "已保存唤醒词，当前未启用");
    }
  };

  const removeRule = async (id: string) => {
    if (!config) return;
    if (await saveRules(config.rules.filter((r) => r.id !== id)) && editing === id) startNew();
  };

  const toggleRule = async (rule: AmaRule) => {
    if (!config) return;
    await saveRules(config.rules.map((r) => (r.id === rule.id ? { ...r, enabled: !r.enabled } : r)));
  };

  const stopRun = async (runId: string) => {
    try {
      await api.stopAmaRun(runId);
      onToast(copy.amaStopRequested);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : copy.amaStopFailed);
    }
  };

  const preview = async () => {
    const query = mrQuery.trim();
    if (!query || mrBusy) return;
    setMrBusy(true);
    setMrError(null);
    setMrResult(null);
    try {
      setMrResult(await api.mrPreview({ query }));
    } catch (err) {
      setMrError(err instanceof Error ? err.message : copy.amaMrPreviewFailed);
    } finally {
      setMrBusy(false);
    }
  };

  const runApprove = async () => {
    const query = mrQuery.trim();
    if (!query || mrBusy) return;
    if (!mrConfirm) {
      setMrError(copy.amaMrNeedConfirm);
      return;
    }
    setMrBusy(true);
    setMrError(null);
    setMrResult(null);
    try {
      setMrConfirm(false);
      setMrResult(await api.mrRun({ query, kind: "mr_approve", preview: false, confirm: true }));
    } catch (err) {
      setMrError(err instanceof Error ? err.message : copy.amaMrApproveFailed);
    } finally {
      setMrBusy(false);
    }
  };

  if (history) return <>
    {error && <div className="wb-login-error" role="alert">{error}</div>}
    <RunHistory runs={runs} harnesses={harnesses} onRefresh={load} onStop={stopRun} />
  </>;

  return (
    <div id="ama-view" className="settings-view wb-ama-panel" data-testid="ama-panel">
      <div className="ama-dual-islands">
        <aside className="ama-rail-island" aria-label="快捷指令列表" data-testid="ama-config-card">
          <div className="ama-rail-top">
            <div className="ama-rail-title-row">
              <div className="ama-rail-title-group"><h2>唤醒词</h2>
                <span className="ama-count-pill num">{config?.rules.filter(r => r.enabled).length ?? 0} / {config?.rules.length ?? 0}</span>
              </div>
              <label className="ama-toggle is-ok">
                <input type="checkbox" checked={config?.enabled ?? false} disabled={busy || !config}
                  onChange={() => void toggleEnabled()} aria-label={copy.amaEnableAria} data-testid="ama-enabled-toggle" />
              </label>
            </div>
            <p className="settings-helper">总开关{config?.enabled ? "已开启" : "已关闭"}，单条规则可独立启停。</p>
          </div>
          <div className="ama-rule-list" data-testid="ama-rules">
            {!config?.rules.length && <p className="settings-helper">{copy.amaNoRules}</p>}
            {config?.rules.map(rule => (
              <div key={rule.id} className="ama-rule" data-testid={`ama-rule-${rule.id}`} aria-pressed={editing === rule.id}>
                <button type="button" className="ama-rule-top" disabled={busy} onClick={() => {
                  setEditing(rule.id);
                  setDraft(rule);
                  setError(null);
                }}>
                  <span className="ama-rule-ident"><span className="ama-rule-trigger">{rule.trigger_prefix}</span>
                    <span className="ama-rule-name">{rule.name}</span>
                  </span>
                  <span className={rule.enabled ? "ama-rule-dot on" : "ama-rule-dot"} />
                </button>
                <div className="ama-rule-meta">
                  <label>
                    <input type="checkbox" checked={rule.enabled} disabled={busy} onChange={() => void toggleRule(rule)}
                      aria-label={`${copy.amaEnableAria} ${rule.id}`} data-testid={`ama-rule-toggle-${rule.id}`} />
                    {[rule.harness, ...(rule.steps ?? []).map(s => s.harness)].join(" → ")}
                  </label>
                  <button className="workbench-action" disabled={busy} onClick={() => void removeRule(rule.id)}
                    data-testid={`ama-rule-remove-${rule.id}`}>{copy.amaRemove}</button>
                </div>
              </div>
            ))}
          </div>
          <div className="ama-rail-foot">
            <button type="button" className="workbench-action" disabled={busy} onClick={startNew}>+ 新增唤醒词</button>
          </div>
        </aside>
        <div className="ama-workspace-island">
          <div id="ama-rule-editor">
            <header className="ama-ws-head">
              <div className="ama-ws-ident">
                <span className="ama-trigger-badge">{draft.trigger_prefix || "/"}</span>
                <strong className="ama-editor-title">{draft.name || "新增唤醒词"}</strong>
                <span className="ama-ws-summary-chip">{draft.harness}</span>
              </div>
              {existing && <button type="button" className="workbench-action" disabled={busy} onClick={() => setDraft(existing)}>撤销编辑</button>}
            </header>
            <div className="ama-ws-body">
              {error && <div className="wb-login-error" role="alert" data-testid="ama-error">{error}</div>}
              <div className="ama-core-card">
                <h3>指令配置</h3>
                <p className="settings-helper">仅识别本人发送的指令。{draft.conversation_urns?.length ? "仅限已指定的 " + draft.conversation_urns.length + " 个会话。" : "未限制会话范围。"}</p>
                <div className="wb-form-row" data-testid="ama-rule-form">
                  <label className="settings-field">
                    <span>{copy.amaRuleId}</span>
                    <input
                      className="workbench-input"
                      disabled={Boolean(editing)}
                      value={draft.id}
                      onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                      placeholder="q1"
                      data-testid="ama-rule-id"
                    />
                  </label>
                  <label className="settings-field">
                    <span>{copy.amaRuleName}</span>
                    <input
                      className="workbench-input"
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      placeholder="Q&A"
                      data-testid="ama-rule-name"
                    />
                  </label>
                  <label className="settings-field">
                    <span>{copy.amaRuleTrigger}</span>
                    <input
                      className="workbench-input"
                      value={draft.trigger_prefix}
                      onChange={(e) => setDraft({ ...draft, trigger_prefix: e.target.value })}
                      placeholder="/ama"
                      data-testid="ama-rule-trigger"
                    />
                  </label>
                  <label className="settings-field">
                    <span>{copy.amaRuleHarness}</span>
                    <datalist id="ama-harness-options">{harnesses.map(h => <option key={h.id} value={h.id}>{h.label}</option>)}</datalist>
                    <input
                      className="workbench-input"
                      list="ama-harness-options"
                      value={draft.harness}
                      onChange={(e) => setDraft({ ...draft, harness: e.target.value })}
                      placeholder="llm-api"
                      data-testid="ama-rule-harness"
                    />
                  </label>
                  <label className="settings-field">
                    <span>{copy.amaRuleMode}</span>
                    <select
                      className="workbench-input"
                      value={draft.mode}
                      onChange={(e) => setDraft({ ...draft, mode: e.target.value as AmaRuleMode })}
                      data-testid="ama-rule-mode"
                    >
                      <option value="reply">{copy.amaRuleModeReply}</option>
                      <option value="mr_status">{copy.amaRuleModeMrStatus}</option>
                      <option value="mr_approve">{copy.amaRuleModeMrApprove}</option>
                    </select>
                  </label>
                </div>
                {draft.mode === "reply" && <label className="settings-field">
                  <span>给 AI 的指令</span>
                  <textarea rows={4} className="workbench-input" maxLength={8000} value={draft.system_prompt ?? ""}
                    onChange={e => setDraft({ ...draft, system_prompt: e.target.value })} />
                </label>}
                {draft.mode === "reply" && <section className="agent-flow">
                  <h3>多 Agent 调度</h3>
                  <div className="workbench-actions">
                    {harnesses.map(h => <button type="button" key={h.id} className="workbench-action"
                      disabled={!h.available} aria-pressed={draft.harness === h.id}
                      onClick={() => setDraft({...draft,harness:h.id,model:""})}>{h.label}{!h.available && " · 不可用"}</button>)}
                  </div>
                  <label className="settings-field">首步模型<input className="workbench-input" placeholder="使用引擎默认模型" value={draft.model ?? ""}
                    onChange={e => setDraft({...draft, model:e.target.value})}/></label>
                  <p className="settings-helper">依次执行。每一步都能看到原问题和上一步的结果，只提交最后一步的答案。任一步失败即停止。</p>
                  {(draft.steps ?? []).map((step,i,steps) => {
                    const update = (patch: Partial<typeof step>) => setDraft({...draft,steps:steps.map((s,j) => i===j ? {...s,...patch} : s)});
                    return <div className="agent-step" key={i}>
                      <div className="workbench-actions">
                        <strong>第 {i+2} 步</strong>
                        <select className="workbench-input" aria-label={"第"+(i+2)+"步引擎"} value={step.harness}
                          onChange={e => update({harness:e.target.value, model:""})}>
                          {[...new Set([step.harness,...harnesses.filter(h=>h.available).map(h=>h.id)])].map(id=><option key={id}>{id}</option>)}
                        </select>
                        <input className="workbench-input" aria-label={"第"+(i+2)+"步模型"} value={step.model ?? ""} placeholder="默认模型"
                          onChange={e=>update({model:e.target.value})}/>
                        <button className="workbench-action" disabled={!i} onClick={()=>{const next=[...steps]; next.splice(i,1); next.splice(i-1,0,step); setDraft({...draft,steps:next});}}>上移</button>
                        <button className="workbench-action" onClick={()=>setDraft({...draft,steps:steps.filter((_,j)=>i!==j)})}>移除</button>
                      </div>
                      <textarea className="workbench-input" aria-label={"第"+(i+2)+"步指令"} rows={2} maxLength={4000} value={step.prompt} onChange={e=>update({prompt:e.target.value})}/>
                    </div>;
                  })}
                  <button className="workbench-action" disabled={(draft.steps?.length ?? 0)>=7}
                    onClick={()=>setDraft({...draft,steps:[...draft.steps ?? [],{harness:draft.harness,prompt:"核查上一步的结论，整理为最终答复。"}]})}>+ 添加 Agent 步骤</button>
                </section>}
                <details className="ama-advanced">
                  <summary>触发权限与执行参数</summary>
                  <p className="settings-helper">仅识别本人的指令。未选会话时适用于全部会话，取消最后一个勾选会扩大范围。</p>
                  <div className="ama-chat-checks">
                    {[...new Set([...(draft.conversation_urns ?? []), ...chats.map(c => c.urn)])].map(urn =>
                      <label key={urn} className="ama-chat-check">
                        <input type="checkbox" checked={draft.conversation_urns?.includes(urn) ?? false} onChange={e => {
                          const old = draft.conversation_urns ?? [];
                          setDraft({...draft, conversation_urns:e.target.checked ? [...old,urn] : old.filter(value => value !== urn)});
                        }} />
                        {chats.find(c => c.urn === urn)?.title || urn}
                      </label>)}
                  </div>
                  <div className="wb-form-row">
                    <label className="settings-field">每步超时（秒）<input type="number" className="workbench-input" min={1} max={600} value={draft.timeout_seconds ?? 60}
                      onChange={e=>setDraft({...draft,timeout_seconds:Number(e.target.value)})}/></label>
                    <label className="settings-field">回复前缀<input className="workbench-input" value={draft.reply_prefix ?? ""} onChange={e=>setDraft({...draft,reply_prefix:e.target.value})}/></label>
                    <label className="settings-field">回复后缀<input className="workbench-input" value={draft.reply_suffix ?? ""} onChange={e=>setDraft({...draft,reply_suffix:e.target.value})}/></label>
                    <label className="settings-field">上下文消息数<input type="number" min={0} max={60} className="workbench-input"
                      value={draft.context_messages ?? 20} onChange={e => setDraft({...draft,context_messages:Number(e.target.value)})}/></label>
                    <label className="settings-field">回复字数上限<input type="number" min={1} max={8000} className="workbench-input"
                      value={draft.max_chars ?? 3000} onChange={e => setDraft({...draft,max_chars:Number(e.target.value)})}/></label>
                    <label className="settings-field">每小时执行上限<input type="number" min={1} max={100} className="workbench-input"
                      value={draft.max_per_hour ?? 30} onChange={e => setDraft({...draft,max_per_hour:Number(e.target.value)})}/></label>
                  </div>
                </details>
                <div className="ama-ws-actions">
                  <label className="ama-toggle is-ok"><input type="checkbox" checked={draft.listen_self === true}
                    onChange={e => setDraft({ ...draft, listen_self: e.target.checked })} />监听本人新消息</label>
                  {draft.mode === "reply" ? <label className="ama-toggle is-ok"><input type="checkbox" checked={draft.post_reply === true}
                    onChange={e => setDraft({ ...draft, post_reply: e.target.checked })} />按外发策略回复到会话</label> :
                    <span className="settings-helper">聊天指令仅做预览。批准操作需在下方手动确认。</span>}
                  <button
                    type="button"
                    className="workbench-action primary"
                    onClick={() => void addRule()}
                    disabled={busy || !config}
                    data-testid="ama-rule-add"
                  >
                    {editing ? "保存修改" : copy.amaAddRule}
                  </button>
                </div>
              </div>

              {/* ---- MR Status / Preview ---- */}
              <div className="ama-core-card" data-testid="mr-panel">
                <div className="wb-card-title">{copy.amaMrStatusPreview}</div>
                <div className="settings-field">
                  <span>{copy.amaMrLinkLabel}</span>
                  <input
                    className="workbench-input"
                    value={mrQuery}
                    disabled={mrBusy}
                    onChange={(e) => {
                      setMrQuery(e.target.value);
                      setMrConfirm(false);
                      setMrResult(null);
                      setMrError(null);
                    }}
                    placeholder="https://devops.example.com/org/devops/123/code/detail/456"
                    data-testid="mr-query-input"
                  />
                </div>
                <label style={{ display: "flex", alignItems: "center", gap: 6, margin: "8px 0", fontSize: 12 }}>
                  <input
                    type="checkbox"
                    disabled={mrBusy}
                    checked={mrConfirm}
                    onChange={(e) => setMrConfirm(e.target.checked)}
                    data-testid="mr-confirm-checkbox"
                  />
                  <span>{copy.amaMrConfirm}</span>
                </label>
                <div className="wb-form-row">
                  <button
                    type="button"
                    className="workbench-action"
                    onClick={() => void preview()}
                    disabled={mrBusy || mrQuery.trim() === ""}
                    data-testid="mr-preview-button"
                  >
                    {mrBusy ? copy.amaMrPreviewChecking : copy.amaMrPreviewButton}
                  </button>
                  <button
                    type="button"
                    className="workbench-action primary"
                    onClick={() => void runApprove()}
                    disabled={mrBusy || mrQuery.trim() === "" || !mrConfirm}
                    data-testid="mr-approve-button"
                  >
                    {copy.amaMrApproveButton}
                  </button>
                </div>
                {mrError ? (
                  <div className="wb-login-error" role="alert" data-testid="mr-error">
                    {mrError}
                  </div>
                ) : null}
                {mrResult ? (
                  <div className="wb-ama-run" data-testid="mr-result">
                    <div className="wb-ama-run-top">
                      <span className={`wb-tag ${mrResult.ok ? "ok" : "danger"}`}>{mrResult.outcome}</span>
                      {mrResult.mr_id ? <span className="wb-tag muted">MR {mrResult.mr_id}</span> : null}
                    </div>
                    <div className="wb-ama-run-reply">{mrResult.message}</div>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
