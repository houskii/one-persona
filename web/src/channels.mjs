/**
 * Live Multi-Source Channel Workbench (im-shadow-wechat + Context Gateway plugin status).
 * Replaces the static #wechat-channel-panel placeholder with real data from /api/v1/*.
 */

import { v1Api } from "./api.mjs";

function fmtTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mountMultiSourceChannels() {
  const panel = document.getElementById("wechat-channel-panel");
  if (!panel) return;

  let loadedOnce = false;
  let currentSource = "im-shadow-wechat";
  let activeConv = null;
  let searchTimer = null;

  panel.innerHTML = "";
  const shell = el("div", "wechat-live-shell");

  // Header bar: channel badge + plugin health pills + quick switch buttons
  const header = el("div", "wechat-live-header");
  const titleWrap = el("div", "wechat-live-title");
  titleWrap.append(
    el("span", "", "微信 · im-shadow-wechat"),
    el("span", "wechat-live-badge", "只读 WAL 镜像")
  );

  const pluginsStrip = el("div", "wechat-live-plugins");
  const actionsWrap = el("div", "wechat-live-plugins");

  const modeBtn = el("button", "workbench-action", "切换全渠道融合流");
  modeBtn.type = "button";
  const refreshBtn = el("button", "workbench-action", "刷新");
  refreshBtn.type = "button";
  const backLarkBtn = el("button", "workbench-action primary", "返回飞书工作台");
  backLarkBtn.type = "button";
  actionsWrap.append(modeBtn, refreshBtn, backLarkBtn);

  header.append(titleWrap, pluginsStrip, actionsWrap);

  // Body: 2-column conversation list + transcript
  const body = el("div", "wechat-live-body");

  const sidebar = el("div", "wechat-live-sidebar");
  const searchBox = el("div", "wechat-live-search");
  const searchInput = el("input");
  searchInput.type = "search";
  searchInput.placeholder = "搜索微信会话 / 联系人…";
  searchBox.append(searchInput);
  const listEl = el("div", "wechat-live-list");
  sidebar.append(searchBox, listEl);

  const thread = el("div", "wechat-live-thread");
  const threadHead = el("div", "wechat-thread-head");
  const threadTitle = el("strong", "", "请选择左侧会话");
  const threadSub = el("span", "wechat-chat-time", "");
  threadHead.append(threadTitle, threadSub);
  const msgsEl = el("div", "wechat-thread-msgs");
  msgsEl.append(el("div", "wechat-empty-state", "点击左侧任意会话，实时读取本地 WAL 镜像中的消息记录（严格只读，不改动客户端已读状态）。"));
  thread.append(threadHead, msgsEl);

  body.append(sidebar, thread);
  shell.append(header, body);
  panel.append(shell);

  async function renderPlugins() {
    pluginsStrip.innerHTML = "";
    try {
      const { plugins = [] } = await v1Api.plugins();
      for (const entry of plugins) {
        const m = entry.manifest || {};
        const h = entry.health || {};
        const pill = el("span", `op-plugin-pill ${h.state || ""}`);
        pill.title = (h.guide && h.guide.join("\n")) || h.error || h.via || m.description || "";
        pill.append(el("span", "dot"), el("span", "", `${m.id}: ${h.state || "unknown"}`));
        pluginsStrip.append(pill);
      }
    } catch (err) {
      pluginsStrip.append(el("span", "op-plugin-pill error", `网关离线: ${err.message}`));
    }
  }

  async function loadConversations() {
    listEl.innerHTML = "";
    listEl.append(el("div", "wechat-empty-state", "正在从上下文网关加载会话…"));
    try {
      const q = searchInput.value.trim();
      const { conversations = [] } = await v1Api.conversations({ source: currentSource, q, limit: 60 });
      listEl.innerHTML = "";
      if (!conversations.length) {
        listEl.append(
          el(
            "div",
            "wechat-empty-state",
            q
              ? `未找到包含「${q}」的会话。`
              : "暂无会话数据。如尚未提取微信密钥，请在终端运行：one-persona auth wechat"
          )
        );
        return;
      }
      for (const conv of conversations) {
        const row = el("button", "wechat-chat-row");
        row.type = "button";
        if (activeConv && activeConv.urn === conv.urn) row.classList.add("active");
        const top = el("div", "wechat-chat-top");
        const prefix = currentSource === "all" ? `[${conv.source.replace("im-shadow-", "")}] ` : "";
        top.append(
          el("span", "wechat-chat-name", `${prefix}${conv.title}`),
          el("span", "wechat-chat-time", fmtTime(conv.updated_at_ms))
        );
        const sub = el("div", "wechat-chat-sub");
        sub.append(
          el("span", "wechat-chat-summary", conv.summary || (conv.kind === "dm" ? "私聊" : "群聊")),
          conv.unread_count > 0 ? el("span", "wechat-live-badge", String(conv.unread_count)) : el("span", "", "")
        );
        row.append(top, sub);
        row.addEventListener("click", () => {
          activeConv = conv;
          for (const item of listEl.querySelectorAll(".wechat-chat-row")) item.classList.remove("active");
          row.classList.add("active");
          loadMessages(conv);
        });
        listEl.append(row);
      }
      if (!activeConv && conversations.length) {
        activeConv = conversations[0];
        listEl.firstElementChild?.classList.add("active");
        loadMessages(activeConv);
      }
    } catch (err) {
      listEl.innerHTML = "";
      listEl.append(el("div", "wechat-empty-state", `加载失败：${err.message}`));
    }
  }

  async function loadMessages(conv) {
    threadTitle.textContent = conv.title;
    threadSub.textContent = `${conv.source} · ${conv.kind === "dm" ? "私聊" : "群聊"} · ${conv.native_id}`;
    msgsEl.innerHTML = "";
    msgsEl.append(el("div", "wechat-empty-state", "加载消息中…"));
    try {
      const { messages = [] } = await v1Api.messages({
        source: conv.source,
        conversation: conv.native_id,
        limit: 60,
      });
      msgsEl.innerHTML = "";
      if (!messages.length) {
        msgsEl.append(el("div", "wechat-empty-state", "该会话暂无可显示的文本消息。"));
        return;
      }
      for (const m of messages) {
        const bubble = el("div", `wechat-msg ${m.is_mine ? "mine" : ""}`);
        const meta = el("div", "wechat-msg-meta");
        meta.append(el("span", "", m.sender_name || m.sender_id || "未知"), el("span", "", fmtTime(m.timestamp_ms)));
        const bodyText = el("div", "", m.text);
        bubble.append(meta, bodyText);
        msgsEl.append(bubble);
      }
      msgsEl.scrollTop = msgsEl.scrollHeight;
    } catch (err) {
      msgsEl.innerHTML = "";
      msgsEl.append(el("div", "wechat-empty-state", `读取消息失败：${err.message}`));
    }
  }

  modeBtn.addEventListener("click", () => {
    currentSource = currentSource === "im-shadow-wechat" ? "all" : "im-shadow-wechat";
    activeConv = null;
    titleWrap.firstElementChild.textContent =
      currentSource === "all" ? "全渠道融合 · Context Gateway" : "微信 · im-shadow-wechat";
    modeBtn.textContent = currentSource === "all" ? "仅看微信" : "切换全渠道融合流";
    searchInput.placeholder = currentSource === "all" ? "搜索飞书 + 微信会话…" : "搜索微信会话 / 联系人…";
    loadConversations();
  });

  refreshBtn.addEventListener("click", () => {
    renderPlugins();
    loadConversations();
  });

  backLarkBtn.addEventListener("click", () => {
    const larkOpt = document.querySelector('[data-channel-option="lark"]');
    if (larkOpt) larkOpt.click();
  });

  searchInput.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadConversations, 220);
  });

  function activateIfVisible() {
    if (!panel.hidden && !loadedOnce) {
      loadedOnce = true;
      renderPlugins();
      loadConversations();
    }
  }

  const observer = new MutationObserver(activateIfVisible);
  observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  activateIfVisible();
}
