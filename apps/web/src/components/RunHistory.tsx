import { useEffect, useState } from "react";

import { api } from "../api/client";
import type { AmaHarnessInfo, AmaRunRecord } from "../api/types";
import { copy, fullTime, hhmm, sourceShortLabel } from "../lib/copy";
import { initialOf } from "../lib/security";

interface Props {
  runs: AmaRunRecord[];
  harnesses: AmaHarnessInfo[];
  onRefresh: () => void;
  onStop: (id: string) => void;
}

const filters = ["全部", "执行中", "已完成", "异常 / 停止"];
const group = (run: AmaRunRecord) => run.status === "running" ? 1 : run.status === "completed" ? 2 : 3;

export function RunHistory({ runs, harnesses, onRefresh, onStop }: Props) {
  const [names, setNames] = useState(new Map<string, string>());
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(0);
  useEffect(() => {
    let active = true;
    void api.conversations({ limit: 200 }).then(page => {
      if (active) setNames(new Map(page.items.map(c => [c.urn, c.title])));
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const title = (r: AmaRunRecord) => names.get(r.conversation_urn) ||
    sourceShortLabel(r.source_id) + " · " + r.conversation_urn.split("/").pop();
  const matches = runs.filter(r => [title(r), r.query, r.rule_name, r.reply].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const groups = new Map<string, AmaRunRecord[]>();
  for (const run of matches) {
    if (filter && group(run) !== filter) continue;
    const key = run.conversation_urn;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(run);
  }
  const current = groups.get(selected) ?? groups.values().next().value ?? [];
  const first = current[0];
  const days = new Map<string, AmaRunRecord[]>();
  for (const run of current) {
    const day = new Date(run.started_at_ms).toLocaleDateString("zh-CN");
    if (!days.has(day)) days.set(day, []);
    days.get(day)!.push(run);
  }
  return (
    <div id="ama-view" data-testid="run-history">
      <div className="ama-history-hub">
        <aside className="ama-hist-sidebar">
          <header className="ama-hist-side-head">
            <div className="ama-hist-side-title"><h2>按会话聚合</h2><span className="card-tag num">{groups.size} 会话 · {matches.length}</span></div>
            <input className="workbench-input" type="search" aria-label="搜索执行历史" placeholder="搜索会话、问题或回复" value={query} onChange={e => setQuery(e.target.value)} />
            <div className="ama-hist-filters">
              {filters.map((label, i) => <button className="ama-hist-chip" key={label} aria-pressed={i === filter} onClick={() => setFilter(i)}>
                {label}<b>{matches.filter(r => !i || group(r) === i).length}</b>
              </button>)}
            </div>
          </header>
          <div className="ama-hist-chat-list">
            {[...groups].map(([urn, rows]) => {
              const run = rows[0]!;
              return <button className="ama-hist-chat-btn" key={urn} aria-current={first?.conversation_urn === urn} onClick={() => setSelected(urn)}>
                <span className="ama-history-avatar">{initialOf(title(run))}</span>
                <span className="ama-hist-chat-main">
                  <span className="ama-hist-chat-top"><span className="ama-hist-chat-name">{title(run)}</span><span className="ama-hist-chat-time">{hhmm(run.started_at_ms)}</span></span>
                  <span className="ama-hist-chat-meta">{rows.length} 次执行 · {sourceShortLabel(run.source_id)}</span>
                </span>
              </button>;
            })}
          </div>
        </aside>
        <section className="ama-hist-workspace" data-testid="ama-runs-card">
          <header className="ama-hist-ws-head">
            <div className="ama-hist-ws-ident">
              {first && <span className="avatar ocean">{initialOf(title(first))}</span>}
              <div><h2>{first ? title(first) : "执行历史"}</h2><div className="ama-hist-ws-sub">共 {current.length} 次执行{first && " · " + current.filter(r => r.status === "running").length + " 执行中 · 最近 " + hhmm(first.started_at_ms)}</div></div>
            </div>
          </header>
          <div className="ama-hist-ws-body">
            {!first && <div className="empty">{runs.length ? "没有匹配的执行记录" : copy.amaNoRuns}</div>}
            {[...days].map(([day, rows]) => <section key={day} className="analysis-day">
              <div className="analysis-day-divider">{day === new Date().toLocaleDateString("zh-CN") ? "今天" : day} · {rows.length} 条</div>
            {rows.map(r => <details className="ama-run" data-status={["", "running", "done", "error"][group(r)]} key={r.run_id} data-testid={"ama-run-" + r.run_id}>
              <summary>
                <span className="ama-run-head">
                  <span className="ama-run-dot" /><span className="ama-run-trigger">{r.rule_name || r.harness}</span>
                  <span className="ama-run-title">{r.query}</span>
                  <span className="tag">{r.status === "stopped" ? "已停止" : filters[group(r)]}</span>
                </span>
                <span className="ama-run-meta">{fullTime(r.started_at_ms)} · {r.harness} {r.model}</span>
                <span className="ama-run-preview">{r.error || r.reply || r.message}</span>
              </summary>
              <div className="ama-run-body">
                <div className="ama-run-block"><h4>问题</h4><p>{r.query}</p></div>
                {r.steps?.length ? <div className="ama-run-block">
                  <h4>执行轨迹{r.duration_ms != null ? " · " + r.duration_ms + " ms" : ""}</h4>
                  {r.steps.map((step, i) => <p key={i}><time className="num">{hhmm(step.at)}</time>　{step.label}</p>)}
                </div> : null}
                <div className="ama-run-block"><h4>执行结果</h4><p>{r.error || r.reply || r.message || "—"}</p></div>
                {r.l4_outcome && <div className="ama-run-block"><h4>外发状态</h4><p>{r.l4_outcome === "approval_required" ? "待审批" :
                  r.l4_outcome === "accepted" ? "已受理，待回执" : r.l4_outcome === "denied" ? "策略已拒绝" : "未成功"}</p></div>}
                {r.status === "running" && <button type="button" className="workbench-action danger" onClick={() => onStop(r.run_id)} data-testid={"ama-run-stop-" + r.run_id}>{copy.amaStop}</button>}
              </div>
            </details>)}
            </section>)}
          </div>
        </section>
        <aside className="ama-engines-island" data-testid="ama-harnesses-card">
          <header className="ama-engines-head"><h2>本机执行引擎</h2><button className="workbench-action" onClick={onRefresh}>刷新探测</button></header>
          <div className="ama-harnesses-vertical">
            {!harnesses.length && <div className="empty">{copy.amaNoHarnesses}</div>}
            {harnesses.map(h => <div className="ama-harness" key={h.id} data-testid={"ama-harness-" + h.id}>
              <div className="ama-harness-top"><span className="ama-harness-icon" data-tool={h.id}>{initialOf(h.label || h.id)}</span>
                <div className="ama-harness-title">
                  <div className="ama-harness-title-row"><strong>{h.label || h.id}</strong>
                    <span className="ama-harness-usage">{runs.filter(r => r.harness === h.id).length} 次执行</span>
                  </div>
                  <span className="ama-harness-sub">{h.kind}</span>
                </div></div>
              <div className="ama-hist-chat-meta"><span className="tag">{h.available ? copy.amaHarnessAvailable : copy.amaHarnessUnavailable}</span></div>
            </div>)}
          </div>
        </aside>
      </div>
    </div>
  );
}
