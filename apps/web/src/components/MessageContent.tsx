import { useRef, useState, type ReactNode } from "react";
import type { Message } from "../api/types";
import { SafeLink } from "./SafeUrlLink";
import { SafeLinkifiedText } from "./SafeText";
import { initialOf } from "../lib/security";

export function AvatarContent({ label, image }: { label: string; image?: unknown }) {
  const [failed, setFailed] = useState("");
  const key = typeof image === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(image) ? image : "";
  return <>{initialOf(label)}{key && failed !== key && <img key={key} loading="lazy" decoding="async" alt=""
    src={"/api/v1/avatar?key=" + encodeURIComponent(key)} onError={() => setFailed(key)} />}</>;
}

function pairs(value: unknown): [string, string][] {
  return Array.isArray(value) ? value.filter((v): v is [string, string] =>
    Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "string" && !!v[0] && !!v[1]).slice(0, 64) : [];
}

type Entry = Record<string, unknown> & { text: string };

function forwardItems(value: unknown): Entry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is Entry => v && typeof v === "object" && typeof v.text === "string").slice(0, 50);
}

function forwardTitle(text: string) {
  return text.replace(/^\[合并转发\]\s*/, "").replace(/ \(\d+ 条消息\)$/, "") || "聊天记录";
}

function ForwardCard({ text, entries }: { text: string; entries: Entry[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState<Entry[]>([]);
  const current = path.at(-1);
  const items = current ? forwardItems(current.forwarded) : entries;
  const title = forwardTitle(text);
  const count = / \((\d+) 条消息\)$/.exec(text)?.[1] ?? entries.length;
  return <>
    <button type="button" className="bubble forward-card" data-testid="message-text"
      onClick={() => { setPath([]); dialog.current?.showModal(); }}>
      <span className="card-label">合并转发</span>
      <strong className="card-title">{title}</strong>
      {!!count && <span className="card-label">{count} 条记录</span>}
      <span className="forward-action">查看聊天记录 ›</span>
    </button>
    <dialog ref={dialog} className="forward-dialog" aria-label="合并转发的聊天记录">
      <div className="dlg-head"><h2>{current ? forwardTitle(current.text) : title}</h2>
        <button type="button" className="close" aria-label="关闭记录" onClick={() => dialog.current?.close()}>×</button>
      </div>
      {current && <nav className="forward-crumbs" aria-label="转发层级">
        {[title, ...path.slice(0, -1).map(item => forwardTitle(item.text))].map((name, i) =>
          <button key={i} type="button" onClick={() => setPath(path.slice(0, i))}>‹ {name}</button>)}
      </nav>}
      <div className="dlg-body forward-content" key={path.length}>
        {!items.length && <p className="empty">本地镜像中没有可展开的内容。</p>}
        <ol className="forward-items">{items.map((item, i) =>
          <li key={i}><div className="msg-meta">{typeof item.sender === "string" ? item.sender : "发言人"}
            {typeof item.timestamp_ms === "number" && <time>{new Date(item.timestamp_ms).toLocaleString("zh-CN")}</time>}</div>
            {path.length < 4 && forwardItems(item.forwarded).length > 0
              ? <button type="button" className="bubble forward-card" onClick={() => setPath([...path, item])}>
                  <strong className="card-title">{forwardTitle(item.text)}</strong>
                  <span className="forward-action">查看聊天记录 ›</span>
                </button>
              : <SafeLinkifiedText text={item.text}/>}
          </li>)}</ol>
        {!current && Number(count) > entries.length && <p>当前仅显示本地可解析的 {entries.length} 条记录。</p>}
      </div>
    </dialog>
  </>;
}

export function MessageContent({ message }: { message: Message }) {
  const fields = message.ext?.[message.source_id];
  const items = forwardItems(fields?.forwarded);
  if (items.length || message.text.startsWith("[合并转发]")) {
    return <ForwardCard text={message.text} entries={items}/>;
  }
  const tokens = [
    ...pairs(fields?.links).map(([label, href]) => ({label, href})),
    ...pairs(fields?.mentions).map(([, label]) => ({label, href: ""})),
  ];
  const nodes: ReactNode[] = [];
  let at = 0;
  while (tokens.length) {
    const next = tokens.map((t,i) => ({ ...t, i, pos: message.text.indexOf(t.label, at) }))
      .filter(t => t.pos >= 0).sort((a,b) => a.pos - b.pos)[0];
    if (!next) break;
    tokens.splice(next.i, 1);
    if (next.pos > at) nodes.push(<SafeLinkifiedText key={"s" + at} text={message.text.slice(at, next.pos)}/>);
    nodes.push(next.href ? <SafeLink key={next.pos} href={next.href}>{next.label}</SafeLink> :
      <span key={next.pos} className="mention-token">{next.label}</span>);
    at = next.pos + next.label.length;
  }
  return <div className="bubble" data-testid="message-text">{nodes}<SafeLinkifiedText text={message.text.slice(at)}/></div>;
}
