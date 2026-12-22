"use strict";

const byId = id => document.getElementById(id);
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 消息里的表情写成网页复制出来的样子，例如 [坏笑]；在表情列表里能找到的，画成网页同一张图
let emojiCatalog = {emojis: {}, aliases: {}};
function emojiKeyOf(name) {
  return Object.hasOwn(emojiCatalog.emojis, name) ? name : Object.hasOwn(emojiCatalog.aliases, name) ? emojiCatalog.aliases[name] : null;
}
function emojiImage(key) {
  const name = emojiCatalog.emojis[key] || key;
  const image = element("img", "emoji");
  image.alt = "[" + name + "]";
  image.title = name;
  image.loading = "lazy";
  image.src = "/api/emoji/" + encodeURIComponent(key) + "?token=" + encodeURIComponent(liveToken);
  image.addEventListener("error", () => image.replaceWith(document.createTextNode("[" + name + "]")), {once: true});
  return image;
}
function emojiNodes(text) {
  const value = String(text ?? "");
  if (!live || !value.includes("[")) return [document.createTextNode(value)];
  const nodes = [];
  let last = 0;
  for (const match of value.matchAll(/\[([^\[\]\n]{1,40})\]/g)) {
    const key = emojiKeyOf(match[1]);
    if (!key) continue;
    if (match.index > last) nodes.push(document.createTextNode(value.slice(last, match.index)));
    nodes.push(emojiImage(key));
    last = match.index + match[0].length;
  }
  if (last < value.length) nodes.push(document.createTextNode(value.slice(last)));
  return nodes;
}
function textWithEmoji(tag, className, text) {
  const node = element(tag, className);
  node.append(...emojiNodes(text));
  return node;
}
async function loadEmojis() {
  try {
    applyEmojis(await dashboardRequest("/api/emojis"));
  } catch {
    // 表情列表读不到时照常显示 [名字]
  }
}
function applyEmojis(catalog) {
  if (!catalog || !Object.keys(catalog.emojis || {}).length) return;
  emojiCatalog = {emojis: catalog.emojis, aliases: catalog.aliases || {}};
  renderList(true);
  if (view === "chat") renderConversation();
  if (view === "analysis") renderAnalyses(true);
}

const startTime = new Date(2026, 10, 28, 14, 32, 18, 114).getTime();
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});
const timeAt = value => value == null ? "—" : clock.format(value);
const preciseTime = value => timeAt(value) + "." + String(value % 1000).padStart(3, "0");
const liveToken = document.querySelector('meta[name="persona-dashboard-token"]')?.content;
const live = liveToken ? {
  online: false, receipts: [], pending: new Map(), models: new Map(), pinned: [], pinVersion: 0,
  feedRows: [], firstPage: [], extraFeed: [], feedBoxes: [], feedCursor: null, feedChecked: 0,
  filter: "focus", feedObservedAt: null, session: {}, events: null, eventsOnline: false,
} : null;
let nextEventId = 1;
function incoming(author, text, beforeSeconds, latency, color) {
  return {
    id: nextEventId++, author, text, color, time: startTime - beforeSeconds * 1000,
    latency, stored: Math.min(latency, 3 + latency % 6), direction: "received"
  };
}

const DEMO_FORWARD = {
  ...incoming("林溪", "联调群聊天记录", 34, 65, "ocean"),
  card: {label: "合并转发", forward: true, title: "联调群聊天记录", detail: "2 条记录"},
};
const DEMO_FORWARDED_ITEMS = {
  root: [
    {...incoming("周远", "Android 首轮冷启动测试通过。", 300, 61, "violet"), item: "1"},
    {...incoming("林溪", "补充对照", 240, 63, "ocean"), item: "2",
      card: {label: "合并转发", forward: true, title: "补充对照", detail: "1 条记录"}},
  ],
  "2": [{...incoming("许静", "再补一轮鸿蒙首屏截图。", 360, 64, "violet"), item: "2.1"}],
};

let chats = live ? [] : [
  {
    id: "client", name: "客户端联调群", kind: "普通群", icon: "联", color: "",
    unread: 2, watched: true, status: "监听中",
    messages: [
      incoming("林溪", "测试包更新了。今天主要看冷启动和首屏渲染。", 121, 64, "ocean"),
      incoming("周远", "Android 首轮通过。鸿蒙的结果我整理好后发群里。", 86, 72, "violet"),
      {id: nextEventId++, author: "我", text: "收到，差异截图也贴一下，方便一起看。", time: startTime - 53000, direction: "sent"},
      DEMO_FORWARD,
      incoming("林溪", "鸿蒙那组数据出来了，首屏慢了 80 ms。我把两端的对照发到联调记录里了。", 12, 84, "ocean"),
      incoming("周远", "看到了，先核对启动参数，我来跟。", 0, 96, "violet")
    ]
  },
  {
    id: "release", name: "发布值班", kind: "普通群", icon: "发", color: "violet",
    unread: 1, watched: true, status: "监听中",
    messages: [
      incoming("许静", "今天有两单发布，二组已经在验收了。", 533, 52, "violet"),
      incoming("郭舟", "灰度已到 5%，监控曲线正常。", 244, 68, "ocean")
    ]
  },
  {
    id: "feedback", name: "体验反馈", kind: "话题群", icon: "验", color: "sand",
    unread: 2, watched: true, status: "正在重新读取",
    messages: [
      incoming("陈柚", "发现一处搜索结果加载慢，已经附上录屏。", 812, 117, "sand"),
      incoming("邱然", "我在这个讨论下补了复现步骤。", 702, 151, "violet")
    ]
  },
  {
    id: "lin", name: "林溪", kind: "私聊", icon: "林", color: "ocean",
    unread: 0, watched: true, status: "监听中",
    messages: [incoming("林溪", "今晚方便一起过一下联调项吗？", 891, 81, "ocean")]
  },
  {
    id: "tools", name: "客户端工具组", kind: "普通群", icon: "具", color: "rose",
    unread: 0, watched: true, status: "监听中",
    messages: [incoming("许静", "日志采集脚本已经贴到仓库说明里。", 1646, 73, "rose")]
  },
  {
    id: "check", name: "灰度验收", kind: "普通群", icon: "灰", color: "",
    unread: 0, watched: true, status: "监听中",
    messages: [incoming("郭舟", "这轮验收记录已补齐。", 2111, 76, "ocean")]
  },
  {
    id: "build", name: "构建通知群", kind: "普通群", icon: "构", color: "sand",
    unread: 1, watched: false, status: "可查看",
    messages: [incoming("沈言", "构建产物已打包，可以下载了。", 48, 79, "sand")]
  },
  {
    id: "gu", name: "顾宁", kind: "私聊", icon: "顾", color: "ocean",
    unread: 1, watched: false, status: "可查看",
    messages: [incoming("顾宁", "明早我发你最新的测试记录。", 137, 66, "ocean")]
  }
];

const recent = [62, 49, 58, 93, 78, 71, 69, 57, 101, 86, 76, 61, 68, 52, 89, 93, 70, 82, 118, 93, 80, 151, 87, 96];
const earlier = [85, 72, 77, 64, 156, 113, 120, 70, 105, 64, 84, 88, 127, 99, 73, 82, 63, 166];
const memory = [
  {name: "Chromium 主进程", value: 94, color: "c-main"},
  {name: "渲染与其他子进程", value: 214, color: "c-render"},
  {name: "Playwright 驱动", value: 18, color: "c-driver"}
];
const samples = [
  "刚收到新一轮测量数据，我把结果补到联调记录了。",
  "回调已到，麻烦再看一眼最新一组日志。",
  "这轮对照结束，指标与上次一致。"
];
const DEMO_REQUEST = {
  summary: "发布值班在等灰度检查结果。", category: "request", priority: "high", needs_reply: true,
  reason: "下一步放量前需要确认监控数据。", action_items: ["核对灰度监控"],
  suggested_reply: "我来核对这轮灰度数据，确认后在群里同步。",
};
let selected = chats[0];
let renderedChat;
let view = "chat";
let analysisHistory = newAnalysisHistory();
let analysisFilter = "all";
const analysisWorkspace = {chat: null, tab: "topics", graph: newGraphState()};
let clearingAnalyses = false;
let analysisSearchTimer;
const analysisRuns = new Set();
if (!live) seedDemoAnalyses();
let watchOnly = !live;
let unreadOnly = false;
let numberReceived = live ? 0 : 42;
let now = startTime;
let simulations = 0;
let toastTimer;
let arrivedId = null;

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}
function currentSamples() {
  const short = byId("range").value === "30m";
  if (!live) return short ? recent : [...earlier, ...recent];
  const cutoff = Date.now() - (short ? 30 : 120) * 60000;
  return live.receipts.filter(row => row.received >= cutoff && Number.isFinite(row.write_ms))
    .reverse().map(row => row.write_ms);
}

const ICONS = {
  pin: "M9.5 2.5 13.5 6.5 11 7.5 8.5 10l.5 3-1 1-2.5-2.5L2.5 14.5 1.5 13.5l3-3L2 8l1-1 3 .5L8.5 5l1-2.5z",
  bell: "M8 2.2a3.8 3.8 0 0 0-3.8 3.8v2.6L3 10.4v.8h10v-.8l-1.2-1.8V6A3.8 3.8 0 0 0 8 2.2zM6.6 12.4a1.4 1.4 0 0 0 2.8 0",
  muted: "M8 2.2a3.8 3.8 0 0 0-3.8 3.8v2.6L3 10.4v.8h10v-.8l-1.2-1.8V6A3.8 3.8 0 0 0 8 2.2zM6.6 12.4a1.4 1.4 0 0 0 2.8 0M2.5 2.5l11 11",
  read: "M2.5 8.5 6 12l7.5-8",
  unread: "M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z",
  spark: "M8 1.8 9.4 6.6 14.2 8 9.4 9.4 8 14.2 6.6 9.4 1.8 8 6.6 6.6z",
  shareAgent: "M6.5 2 7.6 5.4 11 6.5 7.6 7.6 6.5 11 5.4 7.6 2 6.5 5.4 5.4zM10 13.5 14 9.5M10.8 9.5H14v3.2",
  history: "M3 8a5 5 0 1 0 1.4-3.5L2.8 6M2.8 3v3h3M8 5.2V8l2 1.2",
};

function icon(name, className = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", ICONS[name]);
  path.setAttribute("fill", name === "unread" ? "currentColor" : "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

// 头像图片经看板转取并缓存；读不到时退回名字首字
function avatarUrl(key) {
  return live && key ? "/api/avatar/" + encodeURIComponent(key) + "?token=" + encodeURIComponent(liveToken) : null;
}

const loadedAvatars = new Set();
const failedAvatars = new Set();

function avatarImage(holder, key) {
  const source = avatarUrl(key);
  if (!source || failedAvatars.has(source)) return holder;
  const image = element("img", "");
  image.alt = "";
  if (loadedAvatars.has(source)) {
    image.decoding = "sync";
    image.addEventListener("error", () => { failedAvatars.add(source); image.remove(); }, {once: true});
    image.src = source;
    holder.append(image);
    return holder;
  }
  image.addEventListener("load", () => { loadedAvatars.add(source); holder.append(image); }, {once: true});
  image.addEventListener("error", () => failedAvatars.add(source), {once: true});
  image.src = source;
  return holder;
}

function avatar(chat, size) {
  const classes = ["avatar", chat.color, ["私聊", "机器人"].includes(chat.kind) ? "dm" : "", size || ""];
  return avatarImage(element("span", classes.filter(Boolean).join(" "), chat.icon), chat.avatar);
}

// 数据源的 red_badge 是角标颜色；没有计数的圆点只来自看板本机的已读位置
function hasUnread(chat) {
  return chat.unread > 0 || chat.dot === true;
}

const unreadLabelFor = count => count > 299 ? "299+" : String(count);

function muteInfo(chat) {
  if (!chat) return null;
  if (chat.muted === true) {
    if (chat.muted_local === true) {
      return {
        listLabel: "本地静音",
        headLabel: chat.watched ? "本地静音 · 不分析" : "本地静音",
        className: "tag mute-persona",
        glyph: "muted",
        title: "仅在 Persona 本地设为免打扰（不影响飞书）；默认跳过自动分析",
        buttonGlyph: "bell",
        buttonText: "取消静音",
        buttonClass: "mute-action-persona",
        buttonTitle: "取消 Persona 本地免打扰，恢复正常提醒与自动分析",
      };
    }
    const source = chat.bot && chat.muted_lark !== true ? "默认静音" : "飞书静音";
    return {
      listLabel: source,
      headLabel: chat.watched ? `${source} · 不分析` : source,
      className: "tag mute-lark",
      glyph: "muted",
      title: `${source === "飞书静音" ? "飞书设为免打扰" : "机器人默认免打扰"}；默认跳过自动分析，点「放行」仅在 Persona 本地移出免打扰`,
      buttonGlyph: "bell",
      buttonText: "放行",
      buttonClass: "mute-action-lark",
      buttonTitle: "仅在 Persona 本地移出免打扰（不改飞书设置），允许参与自动分析",
    };
  }
  if (chat.muted_local === false) {
    return {
      listLabel: "已放行",
      headLabel: "已放行",
      className: "tag mute-unmuted",
      glyph: "bell",
      title: "飞书里为免打扰，已在 Persona 本地放行，正常参与自动分析",
      buttonGlyph: "muted",
      buttonText: "恢复静音",
      buttonClass: "",
      buttonTitle: "恢复跟随飞书的免打扰设置（不改飞书本身）",
    };
  }
  return {
    listLabel: "",
    headLabel: "",
    className: "",
    glyph: "",
    title: "",
    buttonGlyph: "muted",
    buttonText: "本地静音",
    buttonClass: "",
    buttonTitle: "仅在 Persona 本地设为免打扰（不影响飞书设置）",
  };
}

function muteTag(chat, {head = false} = {}) {
  const info = muteInfo(chat);
  const text = head ? info?.headLabel : info?.listLabel;
  if (!text) return null;
  const tag = element("span", info.className);
  tag.title = info.title;
  tag.append(icon(info.glyph, "mute-mark"), document.createTextNode(text));
  return tag;
}

const dayStart = value => new Date(new Date(value).getFullYear(), new Date(value).getMonth(), new Date(value).getDate()).getTime();
const shortClock = new Intl.DateTimeFormat("zh-CN", {hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
const fullDate = value => {
  const date = new Date(value);
  return date.getFullYear() + "/" + (date.getMonth() + 1) + "/" + date.getDate();
};
// 列表时间：今天显示时刻，昨天显示“昨天”，更早显示完整日期
function listTime(value) {
  if (!value) return "";
  const today = dayStart(Date.now());
  if (value >= today) return shortClock.format(value);
  return value >= today - 86400000 ? "昨天" : fullDate(value);
}
function dayLabel(value) {
  const today = dayStart(Date.now());
  if (value >= today) return "今天";
  return value >= today - 86400000 ? "昨天" : fullDate(value);
}
function messageTime(value) {
  if (!value) return "—";
  const today = dayStart(Date.now());
  if (value >= today) return shortClock.format(value);
  return (value >= today - 86400000 ? "昨天 " : fullDate(value) + " ") + shortClock.format(value);
}

function chatRows() {
  if (!live) return chats;
  if (watchOnly) return live.pinned;
  if (!recentReads.size) return live.feedRows;
  // A busy inbox can push a just-read row off the first page during a refresh.
  const key = feedQuery().toString();
  const retained = [...recentReads.keys()].map(id => live.models.get(id))
    .filter(chat => chat && chat.feedKey === key && !live.feedRows.includes(chat));
  return retained.length ? live.feedRows.concat(retained) : live.feedRows;
}

function activity(chat) {
  return Math.max(chat.last_time || 0, chat.messages?.at(-1)?.time || 0);
}

function matchesKind(chat) {
  if (!live || watchOnly || !chat.category) return true;
  return live.filter === "all" || chat.category === live.filter || (live.filter === "focus" && chat.category !== "muted");
}

function rowActions(chat) {
  const more = element("button", "row-more", "•••");
  more.type = "button";
  more.setAttribute("aria-label", chat.name + "，更多操作");
  more.setAttribute("aria-expanded", "false");
  const actions = element("div", "row-actions");
  actions.popover = "auto";
  more.popoverTargetElement = actions;
  actions.addEventListener("toggle", () => {
    const open = actions.matches(":popover-open");
    more.setAttribute("aria-expanded", String(open));
    if (!open) return;
    const anchor = more.getBoundingClientRect();
    const left = anchor.right - actions.offsetWidth;
    const top = anchor.bottom + 4 + actions.offsetHeight <= innerHeight - 8
      ? anchor.bottom + 4 : anchor.top - actions.offsetHeight - 4;
    actions.style.left = Math.max(8, left) + "px";
    actions.style.top = Math.max(8, top) + "px";
  });
  const unread = hasUnread(chat);
  const mute = muteInfo(chat);
  const buttons = [
    ["read", unread ? "read" : "unread", unread ? "标为已读" : "标为未读", null, () => toggleRead(chat)],
    ["pin", "pin", chat.watched ? "取消 Pin" : "Pin 到重点监控", Boolean(chat.watched), () => togglePin(chat)],
    ["mute", mute.buttonGlyph, mute.buttonText + "（不影响飞书）", Boolean(chat.muted), () => toggleMute(chat)],
  ];
  for (const [name, glyph, label, pressed, run] of buttons) {
    if (name === "read" && live?.readMode === "manual" && !unread) continue;
    const button = element("button", "row-action");
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", chat.name + "：" + label);
    if (pressed !== null) button.setAttribute("aria-pressed", String(pressed));
    button.append(icon(glyph), document.createTextNode(label));
    button.addEventListener("click", event => {
      event.stopPropagation();
      actions.hidePopover();
      run();
    });
    actions.append(button);
  }
  return [more, actions];
}

function closeRowActions() {
  document.querySelector(".row-actions:popover-open")?.hidePopover();
}
byId("chat-list").addEventListener("scroll", closeRowActions);
window.addEventListener("resize", closeRowActions);

function chatItem(chat) {
  const row = element("li", "chat-row");
  const button = element("button", "chat-item" + (hasUnread(chat) ? " unread" : ""));
  button.type = "button";
  if (selected?.id === chat.id) button.setAttribute("aria-current", "true");
  const last = chat.messages.at(-1);
  const main = element("span", "");
  main.style.minWidth = "0";
  const top = element("span", "chat-line chat-line-top");
  top.append(element("span", "chat-title", chat.name));
  top.append(element("time", "chat-time num", listTime(activity(chat))));

  const bottom = element("span", "chat-line chat-line-sub");
  const prefix = last && (!["私聊", "机器人"].includes(chat.kind) || last.direction === "sent") ? last.author + "：" : "";
  bottom.append(textWithEmoji("span", "chat-preview", last ? prefix + last.text : chat.preview || "查看最近消息"));
  if (!hasUnread(chat) && recentReads.has(chat.id)) {
    bottom.append(element("span", "recent-read", "刚读"));
  }

  const metaTags = [];
  if (chat.attention?.needs_reply && hasUnread(chat)) {
    const tag = element("span", "tag attention " + chat.attention.priority, "需回复");
    tag.title = chat.attention.summary;
    metaTags.push(tag);
  }
  if (!watchOnly && chat.watched) metaTags.push(element("span", "tag pinned", "监控中"));
  const mute = muteTag(chat);
  if (mute) metaTags.push(mute);
  if (chat.kind === "话题群") metaTags.push(element("span", "tag kind-topic", "话题"));
  if (chat.kind === "机器人") metaTags.push(element("span", "tag kind-bot", "机器人"));

  if (metaTags.length) {
    const tagsRow = element("span", "chat-tags-row");
    tagsRow.append(...metaTags);
    main.append(top, bottom, tagsRow);
  } else {
    main.append(top, bottom);
  }
  const avaWrap = element("span", "chat-ava-wrap");
  avaWrap.append(avatar(chat));
  if (hasUnread(chat)) {
    const badge = "count-badge ava-badge num" + (chat.muted || chat.red_badge === false ? " muted" : "") + (chat.unread > 0 ? "" : " dot");
    avaWrap.append(element("span", badge, chat.unread > 0 ? unreadLabelFor(chat.unread) : ""));
  }
  button.append(avaWrap, main);
  const unreadLabel = !hasUnread(chat) ? "" : (chat.unread > 0 ? "，" + unreadLabelFor(chat.unread) + " 条未读" : "，未读");
  button.setAttribute("aria-label", chat.name + "，" + chat.kind + (chat.muted === true ? "，免打扰" : "") + unreadLabel);
  button.addEventListener("click", () => selectChat(chat, true));
  row.append(button, ...rowActions(chat));
  return row;
}

const LIST_SECTION_PAGE = 20;
const listSectionState = {
  unread: {collapsed: false, limit: LIST_SECTION_PAGE},
  read: {collapsed: false, limit: LIST_SECTION_PAGE},
};
let lastListFilterKey = "";

function sectionHeader(key, label, total, shown, recent) {
  const state = listSectionState[key];
  const header = element("li", "list-section");
  const button = element("button", "list-section-toggle");
  button.type = "button";
  button.setAttribute("aria-expanded", String(!state.collapsed));
  button.dataset.section = key;
  const left = element("span", "list-section-label");
  const title = recent ? "未读 " + (total - recent) + " · 刚读 " + recent : label;
  left.append(element("span", "list-section-chevron", "▾"), element("span", "", title));
  const countText = !state.collapsed && shown < total ? `${shown} / ${total}` : String(total);
  button.append(left);
  if (!recent || (!state.collapsed && shown < total))
    button.append(element("span", "num", countText));
  button.addEventListener("click", () => {
    state.collapsed = !state.collapsed;
    renderList(true);
  });
  header.append(button);
  return header;
}

function sectionMoreItem(key, label, remaining) {
  const row = element("li", "list-section-more");
  const button = element("button", "", `加载更多${label}（还有 ${remaining} 条）`);
  button.type = "button";
  button.dataset.sectionMore = key;
  button.addEventListener("click", () => {
    listSectionState[key].limit += LIST_SECTION_PAGE;
    renderList(true);
  });
  row.append(button);
  return row;
}

let lastListSignature = "";

// Keep placement independent from the DB badge. Only a transition earns a grace period.
const recentReads = new Map();
const recentReadDuration = 8 * 60 * 1000;
const narrowChat = matchMedia("(max-width: 640px)");
let recentReadTimer;
function activeChat() {
  if (view !== "chat" || document.hidden || !document.hasFocus()) return null;
  if (narrowChat.matches && !byId("chat-view").classList.contains("show-thread")) return null;
  return selected;
}

function trackRecentReads() {
  const now = Date.now();
  const active = activeChat();
  let next = Infinity;
  for (const chat of live ? live.models.values() : chats) {
    const unread = hasUnread(chat);
    if (unread) recentReads.delete(chat.id);
    else if (chat.wasUnread) recentReads.set(chat.id, now + recentReadDuration);
    chat.wasUnread = unread;
    let until = recentReads.get(chat.id);
    if (!until) continue;
    if (until <= now) {
      recentReads.delete(chat.id);
      continue;
    }
    if (chat === active) until = Infinity;
    else if (until === Infinity) until = now + recentReadDuration;
    recentReads.set(chat.id, until);
    next = Math.min(next, until);
  }
  clearTimeout(recentReadTimer);
  if (Number.isFinite(next)) recentReadTimer = setTimeout(() => renderList(), next - now);
}

function renderList(force = false) {
  trackRecentReads();
  const query = byId("search").value.trim().toLowerCase();
  const filterKey = JSON.stringify([query, watchOnly, unreadOnly, live?.filter || "", byId("feed-source")?.value || ""]);
  if (filterKey !== lastListFilterKey) {
    lastListFilterKey = filterKey;
    listSectionState.unread.limit = LIST_SECTION_PAGE;
    listSectionState.read.limit = LIST_SECTION_PAGE;
  }
  const visible = chatRows().filter(chat => (!watchOnly || chat.watched) && chat.name.toLowerCase().includes(query)
    && (!unreadOnly || hasUnread(chat)) && matchesKind(chat));
  visible.sort((a, b) => activity(b) - activity(a));
  const signature = JSON.stringify([
    selected?.id || "", watchOnly, unreadOnly, live?.online, live?.feedError, live?.feedBusy,
    listSectionState.unread.collapsed, listSectionState.unread.limit,
    listSectionState.read.collapsed, listSectionState.read.limit,
    visible.map(chat => {
      const last = chat.messages?.at(-1);
      return [chat.id, chat.name, chat.avatar, chat.kind, chat.watched, chat.muted, chat.muted_local, chat.muted_lark,
        chat.status, chat.unread, chat.dot, chat.red_badge, chat.attention?.needs_reply, chat.attention?.priority,
        recentReads.has(chat.id), activity(chat), last?.id || "", last?.text || chat.preview || ""];
    }),
  ]);
  if (!force && signature === lastListSignature) return;
  lastListSignature = signature;
  const items = [];
  const limit = Math.max(40, listSectionState.unread.limit + listSectionState.read.limit);
  const shown = Math.min(visible.length, limit);
  items.push(...visible.slice(0, shown).map(chatItem));
  if (visible.length > shown) items.push(sectionMoreItem("read", "会话", visible.length - shown));
  if (!items.length) {
    const empty = live && !watchOnly && live.feedError ? "会话列表读取失败，可点刷新重试"
      : live && !watchOnly && live.feedBusy ? "读取会话列表…"
      : watchOnly && !chatRows().length ? "可在全部来信里 Pin 要监听的会话" : "没有符合条件的会话";
    items.push(element("li", "empty", empty));
  }
  const list = byId("chat-list");
  const scroll = list.scrollTop;
  list.replaceChildren(...items);
  list.scrollTop = scroll;
}

function selectChat(chat, openThread) {
  if (!chat) return;
  if (selected !== chat) {
    byId("reply-text").value = "";
    byId("send").disabled = true;
  }
  selected = chat;
  if (live) rememberSelection(chat);
  if (!live) chat.unread = 0;
  else {
    if (openThread) {
      chat.submittedPosition = null;
      chat.dividerPosition = chat.read_position;
      chat.dividerCount = chat.unread;
      chat.scrollToUnread = true;
    }
    byId("reply-text").value = live.pending.get(chat.id)?.text || "";
    renderReplyQuote();
    syncComposer();
    loadHistory(chat, {opened: openThread});
  }
  if (openThread) byId("chat-view").classList.add("show-thread");
  renderList();
  renderConversation();
}

function latencyButton(chat, message, label) {
  const duration = live ? message.receipt?.write_ms : message.latency;
  const button = element("button", "lat" + (duration >= percentile(currentSamples(), .95) ? " slow" : ""), label + (duration ?? "—") + (duration == null ? "" : " ms"));
  button.type = "button";
  button.title = "查看时延明细";
  button.setAttribute("aria-label", duration == null ? "查看收件明细" : "查看消息时延 " + duration + " 毫秒");
  button.addEventListener("click", () => openEvent(chat, message));
  return button;
}

const statusClass = {"正在重新读取": "status warn", "可查看": "status neutral", "仅收件": "status neutral", "等待监听": "status neutral"};

const safeUrl = value => typeof value === "string" && /^https?:\/\//.test(value) ? value : "";

function externalLink(url, className, text) {
  const link = element("a", className, text);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function cardRuns(runs) {
  return runs.map(run => {
    const url = safeUrl(run.url);
    const className = (run.style ? "run-" + run.style : "") + (run.color ? " c-" + run.color : "");
    if (url) return externalLink(url, className, run.text);
    if (run.style || run.color) return textWithEmoji("span", className, run.text);
    const nodes = emojiNodes(run.text);
    if (nodes.length === 1) return nodes[0];
    const span = element("span", "");
    span.append(...nodes);
    return span;
  });
}

function codeBlockElement(code, language) {
  const wrap = element("div", "msg-code-wrap");
  const head = element("div", "msg-code-head");
  head.append(element("span", "", language ? language : "代码块"));
  const copyBtn = element("button", "msg-code-copy", "复制");
  copyBtn.type = "button";
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1500);
    } catch (_) {
      copyBtn.textContent = "复制失败";
    }
  };
  head.append(copyBtn);
  const pre = element("pre", "msg-code");
  const codeEl = element("code", "", code);
  pre.append(codeEl);
  wrap.append(head, pre);
  return wrap;
}

function appendMessageText(container, text) {
  const value = String(text || "");
  const fence = /```([^\n`]*)\n([\s\S]*?)```/g;
  let last = 0;
  let match;
  let hasFence = false;
  while ((match = fence.exec(value)) !== null) {
    hasFence = true;
    const before = value.slice(last, match.index).replace(/^\n+|\n+$/g, "");
    if (before) container.append(textWithEmoji("p", "msg-prose", before));
    const lang = (match[1] || "").trim();
    const code = (match[2] || "").replace(/\n$/, "");
    container.append(codeBlockElement(code, lang));
    last = fence.lastIndex;
  }
  if (!hasFence) {
    container.append(textWithEmoji("p", "msg-prose", value));
    return false;
  }
  const tail = value.slice(last).replace(/^\n+|\n+$/g, "");
  if (tail) container.append(textWithEmoji("p", "msg-prose", tail));
  return true;
}

function cardBlocks(blocks) {
  return blocks.map(block => {
    if (block.type === "text") {
      const text = element("p", "rich-text" + (block.note ? " note" : ""));
      text.append(...cardRuns(block.runs));
      return text;
    }
    if (block.type === "code") {
      return codeBlockElement(block.text || "", block.language || "");
    }
    if (block.type === "columns") {
      const row = element("div", "rich-columns");
      row.append(...block.columns.map(column => {
        const cell = element("div", "");
        cell.append(...cardBlocks(column));
        return cell;
      }));
      return row;
    }
    if (block.type === "table") {
      const wrap = element("div", "rich-table");
      const table = element("table", "");
      const head = element("tr", "");
      head.append(...block.header.map(name => element("th", "", name)));
      const body = element("tbody", "");
      body.append(...block.rows.map(cells => {
        const row = element("tr", "");
        row.append(...cells.map(runs => {
          const cell = element("td", "");
          cell.append(...cardRuns(runs));
          return cell;
        }));
        return row;
      }));
      const thead = element("thead", "");
      thead.append(head);
      table.append(thead, body);
      wrap.append(table);
      return wrap;
    }
    if (block.type === "actions") {
      const actions = element("div", "rich-actions");
      actions.append(...block.buttons.map(button => safeUrl(button.url)
        ? externalLink(button.url, "", button.text) : element("span", "", button.text)));
      return actions;
    }
    if (block.type === "panel") {
      const panel = element("details", "");
      const summary = element("summary", "");
      summary.append(...(block.title.length ? cardRuns(block.title) : [document.createTextNode("展开")]));
      panel.append(summary, ...cardBlocks(block.blocks));
      return panel;
    }
    if (block.type === "hr") return element("hr", "");
    return element("p", "rich-placeholder", "［" + (block.text || "内容") + "暂不展示］");
  });
}

function richCard(card) {
  const bubble = element("div", "bubble rich");
  const head = element("div", "rich-head" + (card.template ? " " + card.template : ""));
  head.append(element("strong", "", card.title || card.summary || "卡片消息"));
  if (card.subtitle) head.append(element("p", "", card.subtitle));
  if (card.tags?.length) {
    const tags = element("div", "card-tags");
    tags.append(...card.tags.map(tag => element("span", "card-tag" + (tag.color ? " c-" + tag.color : ""), tag.text)));
    head.append(tags);
  }
  bubble.append(head);
  if (card.blocks.length) {
    const body = element("div", "rich-body");
    body.append(...cardBlocks(card.blocks));
    bubble.append(body);
  }
  return bubble;
}

// 图片由当前数据源按会话和消息 ID 解析
function pictureBubble(message, card, chat) {
  const caption = message.text && !["图片", "表情"].includes(message.text) ? message.text : "";
  const bubble = element("div", "bubble" + (caption ? "" : " media"));
  if (caption) bubble.append(textWithEmoji("p", "", caption));
  const pictures = element("div", "pictures");
  for (const picture of card.images) {
    if (!live || !chat || !message.id) {
      pictures.append(element("span", "image-missing", card.label));
      continue;
    }
    const image = element("img", "msg-image");
    image.alt = card.label;
    image.loading = "lazy";
    if (picture.width && picture.height) {
      const scale = Math.min(1, 360 / picture.width, 320 / picture.height);
      image.width = Math.round(picture.width * scale);
      image.height = Math.round(picture.height * scale);
    }
    const source = message.forward_message || message.id;
    const query = new URLSearchParams({token: liveToken});
    if (message.forward_item) query.set("item", message.forward_item);
    image.src = `/api/image/${encodeURIComponent(chat)}/${encodeURIComponent(source)}/${picture.index}?${query}`;
    image.addEventListener("error", () => {
      const retry = element("button", "image-missing image-retry", card.label + "暂不可用 · 重试");
      retry.type = "button";
      retry.title = "可先在飞书桌面端打开该消息，再重新读取本地预览";
      retry.onclick = () => {
        const url = new URL(image.src);
        url.searchParams.set("retry", String(Date.now()));
        retry.replaceWith(image);
        image.src = url.href;
      };
      image.replaceWith(retry);
    });
    pictures.append(image);
  }
  bubble.append(pictures);
  return bubble;
}

function isForwardCard(card) {
  return card?.forward === true || card?.label === "合并转发";
}

function messageBubble(message, chat, openNested) {
  const card = message.card;
  if (!card) {
    if (/```[^\n`]*\n[\s\S]*?```/.test(String(message.text || ""))) {
      const bubble = element("div", "bubble");
      appendMessageText(bubble, message.text);
      return bubble;
    }
    return textWithEmoji("p", "bubble", message.text);
  }
  if (isForwardCard(card)) {
    const button = element("button", "bubble forward-card");
    button.type = "button";
    button.append(element("span", "card-label", "合并转发"), element("strong", "card-title", card.title || "聊天记录"));
    if (card.detail) button.append(element("span", "card-label", card.detail));
    button.append(element("span", "forward-action", "查看聊天记录 ›"));
    button.disabled = !chat || !message.id;
    button.onclick = () => openNested ? openNested(message) : openForward(chat, message);
    return button;
  }
  if (Array.isArray(card.blocks)) return richCard(card);
  if (Array.isArray(card.images)) return pictureBubble(message, card, chat);
  const bubble = element("div", "bubble");
  if (message.text && message.text !== card.title && message.text !== card.label) {
    appendMessageText(bubble, message.text);
  }
  const content = element("div", "message-card");
  content.append(element("span", "card-label", card.label));
  if (card.title && card.title !== card.label) {
    const title = element(card.url ? "a" : "strong", "card-title", card.title);
    if (card.url) {
      title.href = card.url;
      title.target = "_blank";
      title.rel = "noopener noreferrer";
    }
    content.append(title);
  }
  if (card.detail) content.append(element("p", "card-detail", card.detail));
  if (card.expires_at) {
    const date = new Intl.DateTimeFormat("zh-CN", {dateStyle: "medium", timeStyle: "short"}).format(card.expires_at);
    content.append(element("p", "card-detail", (card.expires_at <= Date.now() ? "已过期 · " : "有效期至 ") + date));
  }
  bubble.append(content);
  return bubble;
}

let forwardView = null;

function openForward(chat, message) {
  const dialog = byId("forward-dialog");
  if (!dialog.open) dialog.showModal();
  loadForward({chat, messageId: message.id, trail: [{item: null, title: message.card?.title}]});
}

async function loadForward(state) {
  forwardView = state;
  const dialog = byId("forward-dialog");
  const {chat, messageId, trail} = state;
  const {item, title} = trail.at(-1);
  const subtitle = byId("forward-subtitle");
  subtitle.textContent = title || "";
  subtitle.hidden = !title || title === "聊天记录" || title === "合并转发的聊天记录";
  const crumbs = byId("forward-crumbs");
  crumbs.replaceChildren();
  crumbs.hidden = trail.length === 1;
  for (const [index, step] of trail.entries()) {
    if (index) {
      const separator = element("span", "", "›");
      separator.setAttribute("aria-hidden", "true");
      crumbs.append(separator);
    }
    const label = step.item ? `第 ${step.item.split(".").at(-1)} 条` : "合并转发";
    if (index < trail.length - 1) {
      const back = element("button", "", label);
      back.type = "button";
      back.onclick = () => loadForward({...state, trail: trail.slice(0, index + 1)});
      crumbs.append(back);
    } else {
      const here = element("span", "", label);
      here.setAttribute("aria-current", "page");
      crumbs.append(here);
    }
  }
  const status = byId("forward-status");
  const retry = byId("forward-retry");
  const list = byId("forward-items");
  status.textContent = "正在读取聊天记录…";
  status.hidden = false;
  retry.hidden = true;
  list.replaceChildren();
  byId("forward-content").scrollTop = 0;
  const current = () => dialog.open && forwardView === state;
  try {
    const path = `/api/forward/${encodeURIComponent(chat)}/${encodeURIComponent(messageId)}`;
    const query = item ? "?" + new URLSearchParams({item}) : "";
    const items = live ? (await dashboardRequest(path + query)).items : (DEMO_FORWARDED_ITEMS[item || "root"] || []);
    if (!current()) return;
    status.textContent = items.length ? "" : "没有可展示的聊天记录。";
    status.hidden = Boolean(items.length);
    list.replaceChildren(...items.map(message => {
      const row = element("li", "");
      const name = message.author || "未知发送人";
      const nested = child => loadForward({...state, trail: [...trail, {item: child.item, title: child.card?.title}]});
      const meta = element("div", "analysis-meta num", `${name} · ${messageTime(message.time)}`);
      appendExtensions(meta, message);
      row.append(meta, messageBubble(message, chat, nested));
      return row;
    }));
  } catch (error) {
    if (!current()) return;
    const restricted = ["forward_restricted", "attachment_download_denied"].includes(error.message);
    if (restricted) status.textContent = "这段聊天记录受限，请在飞书客户端内查看。";
    else if (error.message === "forward_contents_unavailable") status.textContent = "当前没有可展开的聊天记录。";
    else status.textContent = "聊天记录读取失败。";
    status.hidden = false;
    retry.hidden = restricted;
    retry.onclick = () => loadForward({...state});
  }
}

const CATEGORY_LABELS = {question: "提问", request: "请求", notice: "通知", discussion: "讨论", alert: "告警", chat: "闲聊", other: "其他"};
const PRIORITY_LABELS = {high: "高优先级", medium: "今天处理", low: "知道即可"};
const ANALYSIS_FILTERS = {
  all: () => true,
  reply: item => item.needs_reply_count > 0,
  high: item => item.high_priority_count > 0,
  failed: item => item.failed_count > 0,
};

function newAnalysisHistory() {
  return {records: new Map(), chats: new Map(), summaries: new Map(), pages: new Map(), dates: [],
    custom: new Map(), customLoaded: new Set(), customLoading: new Set(),
    rosterLoaded: false, rosterLoading: false, rosterFailed: false, rosterVersion: 0,
    search: {query: "", matches: null, failed: false}};
}

function newGraphState() {
  return {range: "day", date: null, data: null, rendered: null, renderer: null, focus: null,
    version: 0, loading: false, failed: false, dirty: true};
}

function analysisChat(record) {
  return live ? (live.models.get(record.chat) || analysisHistory.chats.get(record.chat) || analysisHistory.summaries.get(record.chat)?.chat)
    : chats.find(chat => chat.id === record.chat);
}

function localGraphDay(stamp) {
  const date = new Date(stamp);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, "0")).join("-");
}

function demoTopic(id, topic_key, title, tags, summary, rows, replies) {
  const speakers = new Map();
  for (const row of rows) {
    const person = speakers.get(row.sender_id) || {sender_id: row.sender_id, author: row.author, count: 0};
    person.count++;
    speakers.set(row.sender_id, person);
  }
  const start_at = rows[0].time, end_at = rows.at(-1).time;
  return {id, topic_key, title, tags, summary, start_at, end_at, day: localGraphDay(start_at),
    message_ids: rows.map(row => row.id), message_count: rows.length, speakers: [...speakers.values()],
    key_replies: replies.map(([row, point]) => ({message_id: row.id, sender_id: row.sender_id, author: row.author, time: row.time, point}))};
}

function demoAnalysisRecord(id, chat, created_at, messages, result, error) {
  const message_ids = messages.map(row => row.id);
  return {id, chat, created_at, source: "auto", provider: "magpie", model: "claude-sonnet-4-5", duration_ms: 2080,
    message_ids, period_start: messages[0]?.time, period_end: messages.at(-1)?.time, result, error,
    usage: {input_tokens: 308, output_tokens: 82}, detail: {messages, input_messages: messages.length, context_window: 1000000,
      last_activity_at: messages.at(-1)?.time, system_prompt: "按话题归纳带编号的新消息，提取结论和发言要点。",
      prompt: messages.map((row, index) => `【新】#${index + 1} ${row.author}：${row.text}`).join("\n")}};
}

function seedDemoAnalyses() {
  const withSpeakers = messages => messages.map(row => ({...row, sender_id: row.author}));
  const kmp = withSpeakers(chats[0].messages);
  const topics = [
    demoTopic("demo-kmp:1", "冷启动参数", "两端冷启动对照", ["客户端", "性能"], "Android 首轮通过，鸿蒙需要同批次重新核对启动参数。",
      [kmp[0], kmp[1], kmp[5]], [[kmp[1], "Android 首轮通过，鸿蒙结果整理后同步。"], [kmp[5], "周远会核对启动参数。"]]),
    demoTopic("demo-kmp:2", "鸿蒙首屏", "鸿蒙首屏渲染", ["鸿蒙", "性能"], "同条件下鸿蒙首屏比 Android 慢 80 ms，截图已发到联调记录。",
      [kmp[2], kmp[3], kmp[4]], [[kmp[2], "请补齐差异截图，便于两端一起检查。"], [kmp[4], "鸿蒙首屏慢了 80 ms，已贴两端对照。"]]),
    demoTopic("demo-kmp:3", "验收记录", "联调验收记录", ["验收"], "合并转发记录收录了冷启动数据和下一轮截图要求。",
      [kmp[1], kmp[3]], [[kmp[3], "联调群补充了原始验收记录。"]]),
  ];
  const old = withSpeakers([
    {id: "old-1", author: "周远", time: startTime - 86_400_000, text: "上一轮 Android 冷启动已通过。"},
    {id: "old-2", author: "许静", time: startTime - 86_350_000, text: "晚点补齐本周的性能曲线。"},
  ]);
  const release = withSpeakers(chats[1].messages);
  const records = [
    demoAnalysisRecord("demo-client", "client", startTime, kmp, {summary: "鸿蒙首屏慢了 80 ms，周远会核对启动参数。",
      category: "discussion", priority: "low", needs_reply: false, topics}),
    demoAnalysisRecord("demo-client-earlier", "client", old[1].time, old, {
      summary: "上一轮冷启动通过，性能曲线等待补齐。", category: "discussion", priority: "low", needs_reply: false,
      topics: [demoTopic("demo-kmp-earlier:1", "冷启动参数", "两端冷启动对照", ["客户端"], old[0].text, [old[0]], []),
        demoTopic("demo-kmp-earlier:2", "性能趋势", "本周性能趋势", ["监控"], old[1].text, [old[1]], [[old[1], old[1].text]])],
    }),
    demoAnalysisRecord("demo-request", "release", startTime - 120_000, release, {...DEMO_REQUEST,
      topics: [demoTopic("demo-request:1", "灰度检查", "发布灰度检查", ["发布", "监控"], "灰度已到 5%，下一轮放量前需要复核监控。",
        release, [[release[1], "灰度已到 5%，监控曲线正常。"]])]}),
    demoAnalysisRecord("demo-failure", "feedback", startTime - 240_000, chats[2].messages, null, "gateway_unreachable"),
  ];
  for (const record of records) analysisHistory.records.set(record.id, record);
}

function durationLabel(ms) {
  return ms == null ? "未上报" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function analysisPeriod(record) {
  const {period_start: start, period_end: end} = record;
  if (start == null || end == null) return ["对话时段", "未记录"];
  if (start === end) return ["对话时间", messageTime(start)];
  if (dayStart(start) === dayStart(end)) {
    const first = messageTime(start);
    return ["对话时段", shortClock.format(start) === shortClock.format(end) ? first : `${first}–${shortClock.format(end)}`];
  }
  const includeYear = new Date(start).getFullYear() !== new Date(end).getFullYear();
  const point = stamp => {
    const date = new Date(stamp);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    const year = includeYear ? `${date.getFullYear()}-` : "";
    return `${year}${month}-${day} ${shortClock.format(stamp)}`;
  };
  return ["对话时段", `${point(start)} – ${point(end)}`];
}

function workbenchButton(label, action) {
  const button = element("button", "workbench-action", label);
  button.type = "button";
  button.onclick = action;
  return button;
}

function copyButton(label, text) {
  return workbenchButton(label, async () => {
    try {
      if (!navigator.clipboard) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(text);
    } catch {
      const focus = document.activeElement;
      const input = element("textarea", "");
      input.value = text;
      input.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.append(input);
      try {
        input.select();
        if (!document.execCommand("copy")) throw new Error("clipboard_unavailable");
      } catch {
        showToast("复制失败，可以手动选中文字复制");
        return;
      } finally {
        input.remove();
        focus?.focus({preventScroll: true});
      }
    }
    showToast("已复制");
  });
}

function openAnalysisChat(record, draft) {
  let chat = analysisChat(record);
  if (!chat || (draft && live && !live.online)) {
    showToast("会话暂时不可用，请检查消息服务连接");
    return;
  }
  const input = byId("reply-text");
  if (draft && (live?.pending.has(chat.id) || (input.value.trim() && !input.readOnly && input.value !== draft))) {
    showToast("请先处理回复框里的消息");
    return;
  }
  if (live && !live.models.has(chat.id)) chat = updateLiveChat({...chat});
  if (!chat.watched && watchOnly) setScope(false);
  if (draft && live) live.replyTo = null;
  selectChat(chat, true);
  setView("chat");
  if (draft && !input.disabled && !input.readOnly) {
    input.value = draft;
    input.dispatchEvent(new Event("input"));
    input.focus();
    showToast("已填入回复框");
  }
}

function analysisSpeakerAvatar(person) {
  const name = person.author || "未知发送人";
  const holder = element("span", "avatar sm", PersonaClusterGraph.initial(name));
  holder.style.backgroundColor = PersonaClusterGraph.topicColor({title: String(person.sender_id || name)});
  holder.style.color = "white";
  return avatarImage(holder, person.avatar);
}

function analysisSpeaker(person, count = null) {
  const chip = element("span", "analysis-speaker" + (count == null ? "" : " analysis-speaker-pill"));
  chip.append(analysisSpeakerAvatar(person), textWithEmoji("span", "", person.author || "未知发送人"));
  if (count != null) chip.append(element("b", "num", `${count} 条`));
  return chip;
}

function shareAgentButton(action) {
  const button = element("button", "workbench-action share-agent-btn");
  button.type = "button";
  button.append(icon("shareAgent"), element("span", "", "分享到 Agent"));
  button.onclick = action;
  return button;
}

function renderRichTopicSummary(text, topic) {
  const p = element("p", "analysis-topic-summary");
  const raw = String(text || "");
  if (!raw) return p;
  const peopleMap = new Map();
  for (const person of [...(topic.speakers || []), ...(topic.key_replies || [])]) {
    const name = String(person?.author || "").trim();
    if (name && name.length >= 2 && !peopleMap.has(name)) peopleMap.set(name, person);
  }
  const names = [...peopleMap.keys()].sort((a, b) => b.length - a.length);
  if (!names.length) {
    return textWithEmoji("p", "analysis-topic-summary", raw);
  }
  const escaped = names.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const rx = new RegExp(`(${escaped.join("|")})`, "g");
  let last = 0;
  let m;
  while ((m = rx.exec(raw)) !== null) {
    if (m.index > last) p.append(textWithEmoji("span", "", raw.slice(last, m.index)));
    const person = peopleMap.get(m[1]);
    const pill = element("span", "inline-speaker-chip");
    pill.append(analysisSpeakerAvatar(person), element("span", "inline-speaker-name", m[1]));
    p.append(pill);
    last = rx.lastIndex;
  }
  if (last < raw.length) p.append(textWithEmoji("span", "", raw.slice(last)));
  return p;
}

function topicChevronSvg() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("class", "analysis-topic-chevron");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", "M6 3.5 10.5 8 6 12.5");
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "1.7");
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  svg.append(p);
  return svg;
}

function analysisTopics(record, topics, singleOpen = false) {
  const stack = element("div", "analysis-topics");
  for (const [idx, topic] of topics.entries()) {
    const card = element("details", "analysis-topic");
    if (singleOpen || idx === 0) card.open = true;
    card.style.setProperty("--topic-color", PersonaClusterGraph.topicColor(topic));
    const head = element("summary", "analysis-topic-top");
    const left = element("div", "topic-head-left");
    const dot = element("span", "topic-color-dot");
    dot.setAttribute("aria-hidden", "true");
    left.append(
      topicChevronSvg(),
      dot,
      textWithEmoji("h3", "", topic.title),
      element("span", "topic-time-subtle num", PersonaClusterGraph.timeRange(topic)),
    );
    const right = element("div", "topic-head-right");
    for (const tag of (topic.tags || []).slice(0, 2)) right.append(textWithEmoji("span", "analysis-topic-tag", tag));
    right.append(element("span", "topic-count-pill num", `${topic.message_count ?? topic.message_ids?.length ?? 0} 条`));
    head.append(left, right);

    const body = element("div", "analysis-topic-body");
    body.append(renderRichTopicSummary(topic.summary, topic));

    const foot = element("footer", "analysis-topic-foot");
    const speakers = element("div", "workbench-actions");
    speakers.setAttribute("aria-label", "话题发言人");
    for (const person of (topic.speakers || []).slice(0, 8)) speakers.append(analysisSpeaker(person, person.count));
    const topicActions = element("div", "workbench-actions");
    topicActions.append(
      shareAgentButton(() => openShareToAgent({kind: "topic", chatId: record.chat, record, topic})),
      workbenchButton("星图定位", () => locateAnalysisTopic(record, topic)),
    );
    foot.append(speakers, topicActions);
    body.append(foot);
    card.append(head, body);
    stack.append(card);
  }
  return stack;
}

function renderAnalysisResult(result, container, record) {
  const priority = result.priority || "low";
  const attention = result.needs_reply || priority !== "low";
  // P0: 需关注 / 需回复与建议回复绝对置顶，一眼即达
  if (attention) {
    const alert = element("div", "analysis-alert" + (result.needs_reply ? " is-action" : ""));
    const topRow = element("div", "analysis-alert-head");
    const labels = element("div", "workbench-actions");
    if (result.needs_reply) labels.append(element("span", "card-tag c-red", "需要回复"));
    if (priority !== "low") labels.append(element("span", `card-tag ${priority === "high" ? "c-red" : "c-orange"}`, PRIORITY_LABELS[priority]));
    topRow.append(labels);
    alert.append(topRow);
    if (result.reason) alert.append(textWithEmoji("p", "analysis-reason", result.reason));
    if (result.action_items?.length) {
      const next = element("div", "analysis-next");
      const list = element("ul");
      list.append(...result.action_items.map(item => textWithEmoji("li", "", item)));
      next.append(element("h3", "", "建议待办"), list);
      alert.append(next);
    }
    if (result.needs_reply && result.suggested_reply) {
      const box = element("div", "suggested");
      const sHead = element("div", "suggested-head");
      sHead.append(element("h3", "", "✦ 建议回复"));
      if (record) {
        const actions = element("div", "workbench-actions");
        const fill = workbenchButton("填入回复框", () => openAnalysisChat(record, result.suggested_reply));
        fill.classList.add("primary");
        const chat = analysisChat(record);
        fill.disabled = !chat || Boolean(live && !["普通群", "私聊", "机器人"].includes(chat.kind));
        if (fill.disabled) fill.title = chat?.kind === "话题群" ? "请复制建议，在话题中的原消息下回复" : "会话暂不可用";
        actions.append(copyButton("复制", result.suggested_reply), fill);
        sHead.append(actions);
      }
      box.append(sHead, textWithEmoji("p", "", result.suggested_reply));
      alert.append(box);
    }
    container.append(alert);
  }

  // P1: 若无话题列表则展示 summary；有多个话题时作为精炼导语（2 行以内折叠感）呈现，不再喧宾夺主
  const hasTopics = Boolean(record && result.topics?.length);
  if (!hasTopics && result.summary) {
    container.append(textWithEmoji("p", "analysis-summary", result.summary));
    const tags = element("div", "analysis-tags");
    if (result.category) tags.append(element("span", "card-tag", CATEGORY_LABELS[result.category] || result.category));
    if (!attention) tags.append(element("span", "card-tag", "无需回复"));
    if (tags.children.length) container.append(tags);
  } else if (hasTopics) {
    container.append(analysisTopics(record, result.topics, result.topics.length === 1));
  }
}

function analysisDisclosure(label) {
  const item = element("details", "analysis-disclosure");
  const body = element("div", "analysis-disclosure-body");
  item.append(element("summary", "", label), body);
  return [item, body];
}

function analysisDetails(record, card) {
  const [original, messages] = analysisDisclosure("对话原文");
  const [expanded, analysis] = analysisDisclosure("模型输入与运行详情");
  expanded.classList.add("analysis-model-detail");
  const facts = element("dl", "agent-panel");
  const context = element("div", "analysis-context");
  analysis.append(facts, context);
  card.append(original, expanded);

  function showFacts(detail) {
    const fields = [
      analysisPeriod(record),
      [record.result || record.usage?.model ? "本次模型" : "请求模型", record.model || "未上报"],
      ["提供方", record.provider || "—"],
      ["分析耗时", durationLabel(record.duration_ms)],
      ["输入 Token", record.usage?.input_tokens?.toLocaleString() ?? "未上报"],
      ["输出 Token", record.usage?.output_tokens?.toLocaleString() ?? "未上报"],
      ["送入模型", detail?.input_messages == null ? "未留存" : `${detail.input_messages} / ${detail.messages?.length ?? 0} 条`],
      ["末条消息到分析", detail?.last_activity_at == null ? "—"
        : (Math.max(0, record.created_at - detail.last_activity_at) / 60000).toFixed(1) + " 分钟"],
    ];
    if (detail?.requested_model && detail.requested_model !== record.model) fields.push(["所选模型", detail.requested_model]);
    if (detail?.context_window) fields.push(["所选模型上下文上限", detail.context_window.toLocaleString() + " Token"]);
    facts.replaceChildren(...fields.map(([label, value]) => {
      const item = element("div", "");
      item.append(element("dt", "", label), element("dd", "", value));
      return item;
    }));
  }

  function showDetail(detail) {
    showFacts(detail);
    const rows = element("ol", "analysis-original");
    const triggers = new Set(record.message_ids);
    const originals = detail.messages || [];
    for (const message of originals) {
      const trigger = triggers.has(message.id);
      const row = element("li", trigger ? "trigger" : "");
      const person = {...message, author: message.author || (message.direction === "sent" ? "我" : "未知发送人")};
      const meta = element("div", "analysis-original-meta analysis-meta num");
      meta.append(textWithEmoji("strong", "", person.author), element("span", "", messageTime(message.time)));
      if (trigger) meta.append(element("span", "card-tag c-blue", "【新】"));
      const tags = detail.message_tags?.[message.id] || (record.result?.topics || []).filter(topic => topic.message_ids.includes(message.id));
      for (const tag of tags) {
        const pill = textWithEmoji("span", "analysis-topic-tag", `#${tag.title}`);
        pill.style.setProperty("--topic-color", PersonaClusterGraph.topicColor(tag));
        meta.append(pill);
      }
      const content = element("div");
      content.append(meta, textWithEmoji("p", "", message.text || message.card?.title || message.card?.label || "正文未保存"));
      if (isForwardCard(message.card)) {
        content.append(workbenchButton("查看合并转发记录", () => openForward(record.chat, message)));
      }
      row.append(analysisSpeakerAvatar(person), content);
      rows.append(row);
    }
    messages.replaceChildren(rows.children.length ? rows : element("p", "analysis-meta", "没有可展示的对话原文"));
    const count = detail.original_count ?? record.message_ids.length;
    if (detail.recovered || originals.length < count) {
      messages.prepend(element("p", "analysis-meta", `已找回 ${originals.length} / ${count} 条消息`));
    }
    if (detail.prompt == null) {
      const notice = element("div", "analysis-notice");
      notice.append(element("p", "analysis-meta", "这条记录生成于留存输入功能启用前，未保存当时的提示词和对话上下文。"),
        reanalyzeButton(record, "用当前设置重新分析", true));
      context.replaceChildren(notice);
      return;
    }
    context.replaceChildren();
    if (detail.prompt_truncated) context.append(element("p", "analysis-meta", "对话较长，模型输入保留了较新的内容。"));
    for (const [label, text] of [["模型收到的对话上下文", detail.prompt], ["系统提示词", detail.system_prompt]]) {
      const [panel, body] = analysisDisclosure(label);
      body.append(element("pre", "analysis-input", text ?? "未保存"));
      if (text != null) body.append(copyButton("复制", text));
      context.append(panel);
    }
  }

  showFacts();
  let loaded = false;
  let loading = false;
  async function loadDetails() {
    if (loaded || loading || (!original.open && !expanded.open)) return;
    loading = true;
    for (const body of [messages, context]) body.replaceChildren(element("p", "analysis-meta", "读取中…"));
    try {
      const detail = live ? await dashboardRequest("/api/analyses/" + encodeURIComponent(record.id)) : record.detail || {};
      showDetail(detail);
      loaded = true;
    } catch {
      for (const body of [messages, context]) {
        body.replaceChildren(workbenchButton("读取失败，重试", loadDetails));
      }
    } finally {
      loading = false;
    }
  }
  original.addEventListener("toggle", loadDetails);
  expanded.addEventListener("toggle", loadDetails);
}

function analysisNode(record) {
  const result = record.result;
  const card = element("article", "analysis-card" + (result ? "" : " failed"));
  const head = element("header", "analysis-head");
  const source = element("div", "record-head-left");
  card.dataset.id = record.id;
  card.dataset.version = String(record.created_at);
  const [, periodText] = analysisPeriod(record);
  const period = element("span", "analysis-period num", periodText);
  const cleanMeta = `${result?.topics?.length || 0} 个话题 · ${record.message_ids.length} 条消息`;
  source.append(period, element("span", "analysis-meta num", cleanMeta));

  const headActions = element("div", "workbench-actions");
  let toggleTopicsBtn = null;
  if (result?.topics?.length > 1) {
    toggleTopicsBtn = element("button", "record-quiet-btn", "展开全部");
    toggleTopicsBtn.type = "button";
    toggleTopicsBtn.onclick = () => {
      const nodes = [...card.querySelectorAll("details.analysis-topic")];
      const shouldOpen = nodes.some(el => !el.open);
      for (const el of nodes) el.open = shouldOpen;
      toggleTopicsBtn.textContent = shouldOpen ? "收起全部" : "展开全部";
    };
    headActions.append(toggleTopicsBtn);
  }

  // 把低频与工程操作（分享本段 / 对话原文 / 模型与耗时 / 重新分析 / 删除）统一收敛进安静的「⋯」次级菜单
  const moreWrap = element("div", "record-more-wrap");
  const moreBtn = element("button", "record-quiet-btn record-more-trigger", "⋯");
  moreBtn.type = "button";
  moreBtn.title = "更多操作与运行详情";
  const moreMenu = element("div", "record-more-menu");
  moreMenu.hidden = true;
  moreBtn.onclick = e => {
    e.stopPropagation();
    const open = moreMenu.hidden;
    document.querySelectorAll(".record-more-menu").forEach(m => { m.hidden = true; });
    moreMenu.hidden = !open;
  };
  moreWrap.append(moreBtn, moreMenu);
  headActions.append(moreWrap);

  head.append(source, headActions);
  card.append(head);
  if (result) renderAnalysisResult(result, card, record);
  else card.append(element("p", "analysis-summary", "分析未完成"),
    element("p", "analysis-meta", agentErrorMessage(record.error || "未知错误")));

  // 底层技术面板默认隐藏，仅在用户从「⋯」主动点击“查看对话原文”或“运行详情”时浮现
  const techDrawer = element("div", "record-tech-zone");
  techDrawer.hidden = true;
  analysisDetails(record, techDrawer);
  card.append(techDrawer);

  const openTech = (cls) => {
    moreMenu.hidden = true;
    techDrawer.hidden = false;
    const target = techDrawer.querySelector(cls);
    if (target) {
      target.open = true;
      target.scrollIntoView({behavior: "smooth", block: "nearest"});
    }
  };
  const delBtn = workbenchButton("删除此记录", () => { moreMenu.hidden = true; deleteOneAnalysis(record); });
  delBtn.classList.add("danger");
  moreMenu.append(
    workbenchButton("分享本时段到 Agent", () => { moreMenu.hidden = true; openShareToAgent({kind: "record", chatId: record.chat, record}); }),
    workbenchButton("查看对话原文", () => openTech("details.analysis-disclosure:not(.analysis-model-detail)")),
    workbenchButton(`运行详情 (${record.model || "模型"} · ${durationLabel(record.duration_ms)})`, () => openTech("details.analysis-model-detail")),
    reanalyzeButton(record, "重新分析"),
    delBtn,
  );

  if (toggleTopicsBtn) {
    card.addEventListener("toggle", event => {
      if (!event.target.classList?.contains("analysis-topic")) return;
      const nodes = [...card.querySelectorAll("details.analysis-topic")];
      toggleTopicsBtn.textContent = nodes.every(el => el.open) ? "收起全部" : "展开全部";
    }, true);
  }
  return card;
}

function matchesAnalysisSearch(record, query) {
  if (!query) return true;
  const {summary, reason, suggested_reply, topics = []} = record.result || {};
  return [summary, reason, suggested_reply, ...topics.flatMap(topic => [topic.title, ...(topic.speakers || []).map(row => row.author)])]
    .some(value => value?.toLowerCase().includes(query));
}

function reanalyzeButton(record, label, inspect = false) {
  const busy = analysisRuns.has(record.id);
  const button = workbenchButton(busy ? "正在分析…" : label, () => reanalyze(record, inspect));
  button.disabled = busy;
  button.dataset.reanalyze = label;
  return button;
}

async function reanalyze(record, inspect) {
  if (analysisRuns.has(record.id)) return;
  analysisRuns.add(record.id);
  renderAnalyses();
  const current = analysisHistory;
  try {
    const result = live
      ? await dashboardRequest("/api/analyze", {chat: record.chat, messages: record.message_ids, analysis_id: record.id})
      : await rerunDemoAnalysis(record);
    if (current === analysisHistory) showNewAnalysis(result, inspect);
    else if (view === "analysis") loadAnalysisRoster(true);
    showToast(live ? "重新分析完成" : "演示分析已完成");
  } catch (error) {
    showToast("重新分析失败 · " + agentErrorMessage(error.message));
  } finally {
    analysisRuns.delete(record.id);
    if (view === "analysis") renderAnalyses();
  }
}

function showNewAnalysis(record, inspect = false) {
  if (view === "analysis") {
    analysisFilter = "all";
    byId("analysis-search").value = "";
    selectAnalysisChat(record.chat);
    analysisWorkspace.tab = "topics";
  }
  rememberAnalysis(record);
  if (view !== "analysis") return;
  byId("analysis-view").scrollTop = 0;
  if (inspect) {
    const card = [...byId("analysis-list").children].find(item => item.dataset.id === record.id);
    if (card) card.querySelector(".analysis-model-detail").open = true;
  }
}

function analysisOrder(a, b) {
  return b.created_at - a.created_at || b.id.localeCompare(a.id);
}

function localAnalysisSummary(chat, records) {
  const rows = [...records].sort(analysisOrder);
  return {chat, analysis_count: rows.length, latest_at: rows[0].created_at,
    latest_overview: rows.find(record => record.result)?.result.summary,
    message_count: rows.reduce((total, row) => total + row.message_ids.length, 0),
    topic_count: rows.reduce((total, row) => total + (row.result?.topics?.length || 0), 0),
    needs_reply_count: rows.filter(row => row.result?.needs_reply).length,
    high_priority_count: rows.filter(row => row.result?.priority === "high").length,
    failed_count: rows.filter(row => !row.result).length};
}

let analysisDate = localIsoDate(0);

function analysisRecordDay(record) {
  const stamp = record?.period_end || record?.period_start || record?.created_at;
  return stamp ? localGraphDay(stamp) : null;
}

function analysisDayLabel(iso) {
  if (!iso || iso === "all") return "全部日期";
  const today = localIsoDate(0);
  const yesterday = localIsoDate(-1);
  const [, month, day] = iso.split("-");
  const short = `${Number(month)}月${Number(day)}日`;
  if (iso === today) return `今天 · ${short}`;
  if (iso === yesterday) return `昨天 · ${short}`;
  return short;
}

function shiftIsoDate(iso, deltaDays) {
  const base = iso && iso !== "all" ? new Date(iso + "T12:00:00") : new Date();
  base.setDate(base.getDate() + deltaDays);
  return localGraphDay(base);
}

function availableAnalysisDates() {
  const today = localIsoDate(0);
  const set = new Set([today, ...(analysisHistory.dates || [])]);
  if (!live) {
    for (const record of analysisHistory.records.values()) {
      const day = analysisRecordDay(record);
      if (day) set.add(day);
    }
  }
  return [...set].sort().reverse();
}

function setAnalysisDate(next) {
  const target = next && next !== "all" ? next : "all";
  if (analysisDate === target) return;
  analysisDate = target;
  analysisHistory.search = {query: "", matches: null, failed: false};
  if (analysisWorkspace.tab === "graph" && target !== "all") {
    analysisWorkspace.graph.date = target;
    analysisWorkspace.graph.dirty = true;
  }
  if (live) {
    loadAnalysisRoster(true);
    if (byId("analysis-search").value.trim()) searchAnalysisRoster();
  }
  renderAnalyses();
}

function renderAnalysisDateBar() {
  const today = localIsoDate(0);
  const yesterday = localIsoDate(-1);
  const dates = availableAnalysisDates();
  const pills = byId("analysis-date-pills");
  const candidates = [today];
  if (dates.includes(yesterday)) candidates.push(yesterday);
  for (const day of dates) {
    if (!candidates.includes(day) && candidates.length < 6) candidates.push(day);
  }
  if (analysisDate !== "all" && !candidates.includes(analysisDate)) candidates.push(analysisDate);
  const buttons = candidates.map(day => {
    const label = day === today ? "今天" : day === yesterday ? "昨天" : day.slice(5).replace("-", "/");
    const button = element("button", "", label);
    button.type = "button";
    button.dataset.analysisDate = day;
    button.title = day;
    button.setAttribute("aria-pressed", String(analysisDate === day));
    return button;
  });
  const allBtn = element("button", "", "全部");
  allBtn.type = "button";
  allBtn.dataset.analysisDate = "all";
  allBtn.setAttribute("aria-pressed", String(analysisDate === "all"));
  buttons.push(allBtn);
  pills.replaceChildren(...buttons);
  const input = byId("analysis-day-input");
  input.max = today;
  input.value = analysisDate === "all" ? "" : analysisDate;
  const nextDay = shiftIsoDate(analysisDate === "all" ? today : analysisDate, 1);
  byId("analysis-day-next").disabled = analysisDate === "all" || nextDay > today;
}

function rosterItems() {
  if (live) {
    return [...analysisHistory.summaries.values()].sort((a, b) =>
      Math.max(b.latest_activity_at ?? 0, b.latest_at ?? 0, b.queue?.last_at ?? 0, b.last_message_at ?? 0)
        - Math.max(a.latest_activity_at ?? 0, a.latest_at ?? 0, a.queue?.last_at ?? 0, a.last_message_at ?? 0)
        || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
        || a.chat.id.localeCompare(b.chat.id));
  }
  const groups = new Map();
  for (const record of analysisHistory.records.values()) {
    if (analysisDate !== "all" && analysisRecordDay(record) !== analysisDate) continue;
    if (!groups.has(record.chat)) groups.set(record.chat, []);
    groups.get(record.chat).push(record);
  }
  const summaries = new Map();
  for (const [chat, records] of groups) {
    const meta = analysisChat(records[0]) || {id: chat, name: `会话 ${chat.slice(-4)}`, kind: "会话", color: "ocean", icon: "会"};
    summaries.set(chat, {...localAnalysisSummary(meta, records), pinned: Boolean(meta.watched)});
  }
  return [...summaries.values()].sort((a, b) =>
    (b.latest_at ?? b.queue?.last_at ?? 0) - (a.latest_at ?? a.queue?.last_at ?? 0) || a.chat.id.localeCompare(b.chat.id));
}

function chatBadge(chat) {
  const wrap = element("span", "analysis-chat-avatar");
  const kind = {"普通群": "群", "话题群": "话题", "私聊": "私", "机器人": "机"};
  const badge = element("span", "analysis-kind-badge", kind[chat.kind] || "会");
  badge.title = chat.kind;
  wrap.append(avatar(chat), badge);
  return wrap;
}

function analysisRosterRow(item) {
  const {chat} = item;
  const row = element("li");
  const button = element("button", "analysis-chat-button");
  button.type = "button";
  button.dataset.chat = chat.id;
  button.setAttribute("aria-current", String(analysisWorkspace.chat === chat.id));
  const content = element("span");
  const top = element("span", "analysis-chat-top");
  const latest = item.latest_activity_at ?? item.latest_at ?? item.queue?.last_at ?? item.last_message_at;
  top.append(textWithEmoji("strong", "analysis-chat-name", chat.name),
    element("time", "analysis-meta num", latest ? listTime(latest) : ""));
  const stats = element("span", "analysis-chat-stats num");
  if (item.needs_reply_count) stats.append(element("span", "card-tag c-red", "需回复"));
  if (item.queue?.count) stats.append(element("span", "card-tag c-blue", `待分析 ${item.queue.count}`));
  if (item.analysis_count) {
    if (item.failed_count === item.analysis_count) stats.append(element("span", "card-tag c-orange", "分析异常"));
    else stats.append(element("span", "roster-subtle-meta", `${item.topic_count} 话题`));
  } else if (!item.queue?.count) {
    stats.append(element("span", "roster-subtle-meta", "未分析"));
  }
  const preview = item.latest_overview || (item.analysis_count ? "暂无分析摘要" : "暂无分析 · 点开可立即分析或分享到 Agent");
  content.append(top, textWithEmoji("span", "analysis-chat-preview", preview), stats);
  button.append(chatBadge(chat), content);
  button.onclick = () => { selectAnalysisChat(chat.id); renderAnalyses(); };
  row.append(button);
  return row;
}

function selectAnalysisChat(chat) {
  if (analysisWorkspace.chat === chat) return;
  analysisWorkspace.chat = chat;
  analysisWorkspace.graph = newGraphState();
  if (analysisDate !== "all") analysisWorkspace.graph.date = analysisDate;
  if (analysisAdhocChat && analysisAdhocChat.id !== chat) analysisAdhocChat = null;
  backfillPanelOpen = false;
}

function analysisPageKey(chat, date = analysisDate) {
  return `${chat}:${date || "all"}`;
}

function analysisPage(chat, date = analysisDate) {
  const key = analysisPageKey(chat, date);
  const pages = analysisHistory.pages;
  if (!pages.has(key)) pages.set(key, {cursor: undefined, loading: false, failed: false});
  return pages.get(key);
}

function renderAnalysisTimeline(chat, refreshEmoji) {
  const rows = [...analysisHistory.records.values()]
    .filter(record => record.chat === chat && (analysisDate === "all" || analysisRecordDay(record) === analysisDate))
    .sort(analysisOrder);
  const page = analysisPage(chat, analysisDate);
  const list = byId("analysis-list");
  const rendered = new Map([...list.children].filter(node => node.dataset.id).map(card => [card.dataset.id, card]));
  const nodes = [];
  let lastDay = null;
  for (const record of rows) {
    if (analysisDate === "all") {
      const day = analysisRecordDay(record);
      if (day && day !== lastDay) {
        nodes.push(element("div", "analysis-day-divider num", analysisDayLabel(day)));
        lastDay = day;
      }
    }
    const previous = rendered.get(record.id);
    const card = !refreshEmoji && previous?.dataset.version === String(record.created_at) ? previous : analysisNode(record);
    if (previous && card !== previous) {
      const oldPanels = previous.querySelectorAll(":scope > details");
      card.querySelectorAll(":scope > details").forEach((panel, index) => { panel.open = oldPanels[index]?.open || false; });
    }
    for (const button of card.querySelectorAll("[data-reanalyze]")) {
      button.disabled = analysisRuns.has(record.id);
      button.textContent = button.disabled ? "正在分析…" : button.dataset.reanalyze;
    }
    nodes.push(card);
  }
  if (nodes.length !== list.children.length || nodes.some((node, index) => node !== list.children[index])) list.replaceChildren(...nodes);
  const status = byId("analysis-status");
  const dayHint = analysisDate === "all" ? "" : `（${analysisDayLabel(analysisDate)}）`;
  status.textContent = page.failed ? "分析记录读取失败"
    : rows.length ? ""
      : live && page.cursor === undefined ? "正在读取分析记录…"
        : `该会话${dayHint}还没有自动分析记录，可点击上方「分享到 Agent」「立即分析」或「历史补分析」。`;
  status.hidden = !status.textContent;
  const more = byId("analysis-more");
  more.hidden = !page.cursor && !page.failed;
  more.disabled = page.loading;
  more.textContent = page.loading ? "正在读取…" : page.failed ? "重试" : "加载更早的分析";
  if (live && page.cursor === undefined && !page.loading && !page.failed) loadAnalyses(chat);
}

function renderAnalyses(refreshEmoji = false) {
  renderAnalysisDateBar();
  const summaries = rosterItems();
  const query = byId("analysis-search").value.trim().toLowerCase();
  const search = analysisHistory.search;
  const matched = search.query === query ? search.matches : null;
  const localMatches = new Set([...analysisHistory.records.values()].filter(row => matchesAnalysisSearch(row, query)).map(row => row.chat));
  const matching = summaries.filter(item => !query || matched?.has(item.chat.id) || localMatches.has(item.chat.id) ||
    item.chat.name.toLowerCase().includes(query) || item.latest_overview?.toLowerCase().includes(query));
  const rows = matching.filter(ANALYSIS_FILTERS[analysisFilter]);
  for (const chip of byId("analysis-filters").querySelectorAll("button")) {
    const filter = chip.dataset.analysisFilter;
    chip.setAttribute("aria-pressed", String(filter === analysisFilter));
    chip.querySelector("span").textContent = matching.filter(ANALYSIS_FILTERS[filter]).length;
  }
  let summary = rows.find(item => item.chat.id === analysisWorkspace.chat);
  if (!summary && analysisAdhocChat && analysisAdhocChat.id === analysisWorkspace.chat) {
    summary = {
      chat: analysisAdhocChat, analysis_count: 0, topic_count: 0, message_count: 0,
      latest_at: 0, failed_count: 0, needs_reply_count: 0, high_priority_count: 0,
      latest_overview: "", queue: null, pinned: Boolean(analysisAdhocChat.watched),
    };
  }
  if (!summary) summary = rows[0];
  if (summary) selectAnalysisChat(summary.chat.id);
  const roster = byId("analysis-chat-list");
  const focusedChat = roster.contains(document.activeElement) ? document.activeElement.dataset.chat : null;
  if (focusedChat && rows.some(item => item.chat.id === focusedChat)) {
    const focusIndex = rows.findIndex(item => item.chat.id === focusedChat);
    roster.replaceChildren(...rows.map(analysisRosterRow));
    roster.children[focusIndex].firstChild.focus({preventScroll: true});
  } else roster.replaceChildren(...rows.map(analysisRosterRow));
  const total = summaries.reduce((count, item) => count + item.analysis_count, 0);
  const dateScope = analysisDayLabel(analysisDate);
  byId("analysis-count").textContent = summaries.length
    ? `${dateScope} · ${summaries.length} 个会话${total ? ` · ${total} 个分析时段` : ""}`
    : `${dateScope} · 暂无活跃会话`;
  byId("analysis-roster-count").textContent = `${rows.length} 个会话`;
  const rosterStatus = byId("analysis-roster-status");
  rosterStatus.textContent = rows.length ? "" : analysisHistory.rosterFailed ? "会话列表读取失败"
    : live && !analysisHistory.rosterLoaded ? "正在读取会话…"
      : query && live && !matched && !search.failed ? "正在搜索…"
        : summaries.length ? "没有匹配的会话"
          : analysisDate === "all" ? "还没有分析记录" : `${dateScope}没有有消息或分析的会话`;
  rosterStatus.hidden = !rosterStatus.textContent;
  const emptyActions = byId("analysis-roster-empty-actions");
  if (!rows.length && !analysisHistory.rosterFailed && (!live || analysisHistory.rosterLoaded) && !query && analysisDate !== "all") {
    const buttons = [];
    const latestOther = availableAnalysisDates().find(day => day !== analysisDate);
    if (latestOther) buttons.push(workbenchButton(`查看 ${analysisDayLabel(latestOther)}`, () => setAnalysisDate(latestOther)));
    buttons.push(workbenchButton("查看全部会话", () => setAnalysisDate("all")));
    emptyActions.replaceChildren(...buttons);
    emptyActions.hidden = false;
  } else {
    emptyActions.replaceChildren();
    emptyActions.hidden = true;
  }
  byId("analysis-roster-retry").hidden = !analysisHistory.rosterFailed && !(query && search.failed);
  const clear = byId("analysis-clear");
  clear.disabled = clearingAnalyses || (!total && analysisDate === "all");
  clear.textContent = clearingAnalyses ? "正在清空…" : "清空记录";
  byId("analysis-clear-chat").disabled = !summary;
  byId("analysis-workspace-empty").hidden = Boolean(summary);
  byId("analysis-workspace-head").hidden = !summary;
  const tab = analysisWorkspace.tab;
  byId("analysis-topics-view").hidden = !summary || tab !== "topics";
  byId("analysis-graph-view").hidden = !summary || tab !== "graph";
  if (!summary) {
    byId("analysis-backfill-panel").hidden = true;
    byId("analysis-backfill-progress").hidden = true;
    return;
  }
  const {chat} = summary;
  const identity = element("div");
  const title = element("div", "analysis-workspace-title");
  title.append(textWithEmoji("h2", "", chat.name), element("span", "card-tag", chat.kind));
  if (summary.pinned) title.append(element("span", "card-tag c-blue", "已置顶"));
  identity.append(title, element("p", "analysis-meta num",
    `${dateScope} · 聚合 ${summary.analysis_count} 个分析时段 · ${summary.topic_count} 个话题`));
  byId("analysis-workspace-chat").replaceChildren(chatBadge(chat), identity);
  const busy = analysisRuns.has(`chat:${chat.id}`);
  byId("analysis-run-chat").disabled = busy || Boolean(live && !live.online);
  byId("analysis-run-chat").textContent = busy ? "正在分析…" : "立即分析";
  const mergeable = [...analysisHistory.records.values()].filter(
    record => record.chat === chat.id && (analysisDate === "all" || analysisRecordDay(record) === analysisDate),
  );
  const mergeBtn = byId("analysis-merge-chat");
  const merging = analysisRuns.has(`merge:${chat.id}`);
  mergeBtn.hidden = !live || (mergeable.length < 2 && !merging);
  mergeBtn.disabled = merging || mergeable.length < 2 || Boolean(live && !live.online);
  mergeBtn.textContent = merging ? "正在合并…" : `合并分析 (${mergeable.length} 条)`;
  mergeBtn.title = "把当前显示的碎片分析合并去重，重新聚合成 1 条完整分析";
  renderBackfillPanel(chat.id);
  const queue = summary.queue;
  const flush = byId("analysis-flush-chat");
  const flushing = analysisRuns.has(`queue:${chat.id}`);
  flush.hidden = !queue?.count && !flushing;
  flush.disabled = flushing || !queue?.count || queue.sealed;
  flush.textContent = flushing ? "正在分析队列…" : `分析已攒队列 (${queue?.count || 0} 条)`;
  flush.title = queue?.count ? analysisQueueTooltip(queue) : "";
  for (const button of byId("analysis-subviews").querySelectorAll("button")) {
    button.setAttribute("aria-selected", String(button.dataset.analysisView === tab));
  }
  if (tab === "topics") renderAnalysisTimeline(chat.id, refreshEmoji);
  else renderAnalysisGraph(chat.id, refreshEmoji);
}

const analysisBackfills = new Map();
let backfillPanelOpen = false;
let backfillPreset = "today";
let backfillSubmitting = false;
let analysisAdhocChat = null;

function localIsoDate(offsetDays = 0) {
  const date = new Date(Date.now() + offsetDays * 86400000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function renderBackfillPanel(chatId) {
  const job = analysisBackfills.get(chatId);
  const running = Boolean(job && (job.state === "fetching" || job.state === "analyzing"));
  const trigger = byId("analysis-backfill-chat");
  trigger.hidden = !live;
  trigger.disabled = Boolean(!live || !live.online);
  trigger.textContent = running ? "补分析进行中…" : "历史补分析";
  const panel = byId("analysis-backfill-panel");
  panel.hidden = !live || !backfillPanelOpen;
  if (!panel.hidden) {
    for (const btn of byId("backfill-presets").querySelectorAll("button")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.preset === backfillPreset));
    }
    const custom = backfillPreset === "custom";
    byId("backfill-dates").hidden = !custom;
    if (custom) {
      if (!byId("backfill-start").value) byId("backfill-start").value = localIsoDate(-2);
      if (!byId("backfill-end").value) byId("backfill-end").value = localIsoDate(0);
    }
    const submit = byId("backfill-submit");
    submit.disabled = backfillSubmitting || running || Boolean(live && !live.online);
    submit.textContent = backfillSubmitting ? "正在启动…" : running ? "补分析中…" : "开始补分析";
  }
  const bar = byId("analysis-backfill-progress");
  if (!job || (job.state === "done" && Date.now() - (job.finished_at || 0) > 15000)) {
    bar.hidden = true;
    bar.classList.remove("error");
    return;
  }
  bar.hidden = false;
  bar.classList.toggle("error", job.state === "error");
  if (job.state === "fetching") {
    bar.textContent = "正在从飞书翻页拉取该时段的历史消息…";
  } else if (job.state === "analyzing") {
    const skipped = job.skipped ? `（已跳过 ${job.skipped} 条已分析）` : "";
    const truncated = job.truncated ? " · 已达单次上限" : "";
    bar.textContent = `已拉取 ${job.fetched} 条${skipped} · 正在分析第 ${Math.min(job.completed_batches + 1, job.total_batches)} / ${job.total_batches} 批（共 ${job.total_messages} 条）${truncated}`;
  } else if (job.state === "done") {
    bar.textContent = job.total_batches
      ? `历史补分析完成：共分析 ${job.total_messages} 条消息（${job.completed_batches} 批）${job.skipped ? `，跳过 ${job.skipped} 条已分析` : ""}`
      : `该时段拉取到 ${job.fetched} 条消息，均已分析过或无需重复分析`;
  } else {
    bar.textContent = "历史补分析失败：" + agentErrorMessage(job.error || "未知错误");
  }
}

function openBackfillForChat(chat) {
  if (!chat || !live) return;
  analysisAdhocChat = chat;
  selectAnalysisChat(chat.id);
  backfillPanelOpen = true;
  setView("analysis");
  renderAnalyses();
}

function applyBackfillJob(job) {
  if (!job?.chat) return;
  const prev = analysisBackfills.get(job.chat);
  analysisBackfills.set(job.chat, job);
  if (prev?.state !== job.state) {
    if (job.state === "done") {
      showToast(job.total_batches
        ? `历史补分析完成：${job.total_messages} 条消息（${job.completed_batches} 批）`
        : "所选时段没有新的未分析消息");
      if (job.total_batches) loadAnalysisRoster(true);
    } else if (job.state === "error") {
      showToast("历史补分析失败：" + agentErrorMessage(job.error || "未知错误"));
    }
  }
  if (view === "analysis") renderAnalyses();
  if (selected && selected.id === record.chat && typeof syncContextIsland === "function") syncContextIsland();
}

async function startBackfillForChat(chatId) {
  if (!live || !chatId || backfillSubmitting) return;
  const body = {chat: chatId, skip_analyzed: byId("backfill-skip").checked};
  if (backfillPreset === "custom") {
    const start = byId("backfill-start").value;
    const end = byId("backfill-end").value;
    if (!start) {
      showToast("请先选择开始日期");
      return;
    }
    body.start_date = start;
    if (end) body.end_date = end;
  } else {
    body.preset = backfillPreset;
  }
  backfillSubmitting = true;
  renderBackfillPanel(chatId);
  try {
    const job = await dashboardRequest("/api/analyses/backfill", body);
    backfillPanelOpen = false;
    applyBackfillJob(job);
    showToast("已开始历史补分析，进度将实时更新");
  } catch (error) {
    showToast("启动历史补分析失败：" + agentErrorMessage(error.message));
  } finally {
    backfillSubmitting = false;
    if (view === "analysis") renderAnalyses();
  }
}

function analysisQueueTooltip(queue) {
  const when = queue.sealed ? "本批已锁定，正在分析或等待重试"
    : queue.meets_threshold ? `预计 ${messageTime(queue.due_at)} 自动分析` : "攒够设定条数后自动分析";
  const first = dayStart(queue.first_at) === dayStart(queue.last_at) ? shortClock.format(queue.first_at) : messageTime(queue.first_at);
  return `已攒 ${queue.count} 条（${first}–${messageTime(queue.last_at)}） · 当前静默门槛 ${quietMinutes(queue.effective_debounce_seconds)} · ${when}`;
}

async function loadAnalysisRoster(refresh = false) {
  const current = analysisHistory;
  if (!live || (!refresh && (current.rosterLoading || current.rosterLoaded))) return;
  const version = ++current.rosterVersion;
  const requestedDate = analysisDate || "all";
  current.rosterLoading = true;
  current.rosterFailed = false;
  try {
    const query = new URLSearchParams({date: requestedDate});
    const [{chats, dates}, backfillState] = await Promise.all([
      dashboardRequest("/api/analyses/chats?" + query),
      dashboardRequest("/api/analyses/backfill").catch(() => ({jobs: {}})),
    ]);
    if (current.rosterVersion !== version) return;
    for (const [chatId, job] of Object.entries(backfillState?.jobs || {})) analysisBackfills.set(chatId, job);
    if (Array.isArray(dates)) current.dates = dates;
    current.summaries = new Map(chats.map(item => [item.chat.id, item]));
    for (const item of chats) current.chats.set(item.chat.id, item.chat);
    current.rosterLoaded = true;
  } catch {
    if (current.rosterVersion === version) current.rosterFailed = true;
  } finally {
    if (current.rosterVersion === version) {
      current.rosterLoading = false;
      if (analysisHistory === current && view === "analysis") renderAnalyses();
      if (typeof syncContextIsland === "function") syncContextIsland();
    }
  }
}

async function searchAnalysisRoster() {
  const current = analysisHistory;
  const query = byId("analysis-search").value.trim().toLowerCase();
  const search = current.search = {query, matches: null, failed: false};
  if (!live || !query) return;
  try {
    const params = new URLSearchParams({q: query, date: analysisDate || "all"});
    const result = await dashboardRequest("/api/analyses/chats?" + params);
    search.matches = new Set(result.chats.map(item => item.chat.id));
    for (const item of result.chats) {
      if (!current.summaries.has(item.chat.id)) current.summaries.set(item.chat.id, item);
      current.chats.set(item.chat.id, item.chat);
    }
  } catch {
    search.failed = true;
  } finally {
    if (analysisHistory === current && current.search === search && view === "analysis") renderAnalyses();
  }
}

async function loadAnalyses(chat = analysisWorkspace.chat, refresh = false) {
  if (!live || !chat) return;
  const current = analysisHistory;
  const requestedDate = analysisDate || "all";
  const state = analysisPage(chat, requestedDate);
  if (state.loading || (!refresh && state.cursor === null)) return;
  const cursor = refresh ? undefined : state.cursor;
  state.loading = true;
  state.failed = false;
  if (view === "analysis") renderAnalyses();
  try {
    const query = new URLSearchParams({chat, limit: "20"});
    if (requestedDate !== "all") query.set("date", requestedDate);
    if (cursor) query.set("cursor", JSON.stringify(cursor));
    const page = await dashboardRequest("/api/analyses?" + query);
    if (!refresh || state.cursor === undefined) state.cursor = page.next_cursor;
    for (const meta of page.chats) current.chats.set(meta.id, meta);
    for (const record of page.analyses) current.records.set(record.id, record);
  } catch {
    state.failed = true;
  } finally {
    state.loading = false;
    if (analysisHistory === current && view === "analysis") renderAnalyses();
  }
}

const SHARE_AGENT_PRESETS = {
  root_cause: {
    label: "分析根因与解决手段",
    instruction: [
      "请先通读以下群聊/对话上下文；如果信息不足以定位根因，请主动使用下方 CLI 命令拉取更多历史消息或查看合并转发/单条详情。",
      "然后从维护者/负责人的视角输出：",
      "1. 问题的完整触发链路与核心根因（结合关键发言人观点与技术细节）；",
      "2. 短期止血手段与长期根治/防呆方案（含利弊权衡）；",
      "3. 草拟一条简洁、专业、可直接同步到群里的回复（以及如需拆分的跟进任务或对齐会议）。",
      "注意：先将分析结果和草拟内容呈现给我确认，未经我明确确认前不要执行发群消息、建任务或约会议等写操作。",
    ].join("\n"),
  },
  progress_tasks: {
    label: "总结进展与任务",
    instruction: [
      "请先通读以下群聊/对话上下文；如需补充前情或细节，请使用下方 CLI 命令检索更多消息。",
      "然后输出：",
      "1. 当前核心进展、已达成结论与尚未闭环的风险/卡点；",
      "2. 按人拆解的待办任务清单（明确责任人、交付物、建议截止时间），并给出对应的飞书任务/会议创建建议；",
      "3. 草拟一条群内进度同步回复。",
      "注意：先将整理结果和草拟内容呈现给我确认，经我确认后再通过 CLI 执行发群回复、给特定人加任务或约会议。",
    ].join("\n"),
  },
  draft_reply: {
    label: "草拟群回复与跟进",
    instruction: [
      "请结合以下群聊/对话上下文理解大家当前的诉求和讨论焦点（必要时用下方 CLI 补充上下文）：",
      "1. 简述发生了什么以及需要我回应的关键点；",
      "2. 以我的口吻草拟 1~2 版可直接发到群里的自然回复；",
      "3. 如有需要，列出建议创建的飞书任务或跟进会议。",
      "注意：先让我确认回复内容与动作，确认后再调用 CLI 发送。",
    ].join("\n"),
  },
};

const shareAgentState = {
  version: 0,
  kind: "chat",
  chatId: null,
  chat: null,
  record: null,
  topic: null,
  records: [],
  messages: [],
  preset: "root_cause",
  loading: false,
  edited: false,
};

function shareAgentClip(text, limit = 240) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

function buildShareAgentText(state = shareAgentState) {
  const chat = state.chat || analysisChat({chat: state.chatId}) || {id: state.chatId || "", name: `会话 ${String(state.chatId || "").slice(-4)}`, kind: "会话"};
  const chatId = chat.id || state.chatId || "";
  const preset = SHARE_AGENT_PRESETS[state.preset] || SHARE_AGENT_PRESETS.root_cause;
  const lines = [];

  lines.push(`# 任务目标（${preset.label}）`);
  lines.push(preset.instruction);
  lines.push("");

  lines.push("# 会话与主题信息");
  lines.push(`- 会话名称：${chat.name}`);
  lines.push(`- 会话 ID：${chatId}`);
  if (chat.kind) lines.push(`- 会话类型：${chat.kind}`);

  if (state.kind === "topic" && state.topic) {
    const topic = state.topic;
    const [, periodText] = state.record ? analysisPeriod(state.record) : ["", ""];
    lines.push(`- 聚焦话题：${topic.title}${topic.tags?.length ? ` [${topic.tags.join(" / ")}]` : ""}`);
    if (periodText) lines.push(`- 对话时段：${periodText}`);
    if (topic.speakers?.length) {
      lines.push(`- 参与发言人：${topic.speakers.map(p => `${p.author}(${p.count}条)`).join("、")}`);
    }
    if (topic.summary) lines.push(`- 话题摘要：${topic.summary}`);
  } else if (state.kind === "record" && state.record) {
    const record = state.record;
    const [, periodText] = analysisPeriod(record);
    lines.push(`- 对话时段：${periodText}（覆盖 ${record.message_ids?.length || 0} 条消息）`);
    if (record.result?.summary) lines.push(`- 时段总结：${record.result.summary}`);
    if (record.result?.topics?.length) {
      lines.push("- 包含话题：");
      for (const topic of record.result.topics) {
        lines.push(`  - 【${topic.title}】${topic.summary || ""}`);
      }
    }
    if (record.result?.action_items?.length) {
      lines.push("- 已识别待办：");
      for (const item of record.result.action_items) lines.push(`  - ${item}`);
    }
  } else {
    const scopeLabel = analysisDayLabel(analysisDate);
    lines.push(`- 视图范围：${scopeLabel}`);
    const records = state.records || [];
    if (records.length) {
      lines.push(`- 近期分析摘要（最近 ${Math.min(records.length, 3)} 个时段）：`);
      for (const rec of records.slice(0, 3)) {
        const [, periodText] = analysisPeriod(rec);
        const overview = rec.result?.summary || "（暂无摘要）";
        lines.push(`  - [${periodText}] ${overview}`);
        for (const topic of (rec.result?.topics || []).slice(0, 4)) {
          lines.push(`    - 话题「${topic.title}」：${shareAgentClip(topic.summary, 160)}`);
        }
      }
    } else {
      lines.push("- 当前暂无自动分析摘要，以下附上该群最新原消息供直接分析。");
    }
  }

  lines.push("");
  lines.push("# 关键对话");
  const keyReplies = [];
  if (state.kind === "topic" && state.topic?.key_replies?.length) {
    for (const r of state.topic.key_replies) keyReplies.push(r);
  } else if (state.kind === "record" && state.record?.result?.topics?.length) {
    for (const t of state.record.result.topics) {
      for (const r of (t.key_replies || []).slice(0, 3)) keyReplies.push({...r, topicTitle: t.title});
    }
  }
  if (keyReplies.length) {
    lines.push("## 关键发言要点");
    for (const r of keyReplies.slice(0, 12)) {
      const prefix = r.topicTitle ? `[${r.topicTitle}] ` : "";
      const when = r.time ? `[${messageTime(r.time)}] ` : "";
      const mid = r.message_id ? ` (msg_id=${r.message_id})` : "";
      lines.push(`- ${prefix}${when}${r.author || "群成员"}：${r.point}${mid}`);
    }
  }

  const msgs = state.messages || [];
  if (msgs.length) {
    if (keyReplies.length) lines.push("");
    lines.push(`## 原始对话片段（共 ${msgs.length} 条）`);
    for (const m of msgs.slice(-25)) {
      const when = m.time ? messageTime(m.time) : "";
      const author = m.author || (m.direction === "sent" ? "我" : "群成员");
      const text = shareAgentClip(m.text || (m.card?.label ? `[${m.card.label}] ${m.card.title || m.card.summary || ""}` : "[非文本消息]"), 320);
      lines.push(`- [${when}] ${author} (msg_id=${m.id}): ${text}`);
    }
  } else if (!keyReplies.length) {
    lines.push(state.loading ? "（正在加载原始对话片段…）" : "（暂无本地对话片段，请直接使用下方 persona CLI 拉取最新消息）");
  }

  const sampleMsgId = msgs.at(-1)?.id || state.topic?.message_ids?.at(-1) || state.record?.message_ids?.at(-1) || "<message_id>";
  const isTopicGroup = chat.kind === "话题群";

  lines.push("");
  lines.push("# Agent 可用的 CLI 工具指引");
  lines.push("## 1. 检索更多群消息 / 查看详情（只读，可按需直接执行）");
  lines.push("```bash");
  lines.push(`# 拉取该群最新 N 条消息（1~200，自动翻页并带发送人昵称，支持 --text 易读文本）`);
  lines.push(`persona recent --chat ${chatId} -n 50 --text`);
  lines.push(`# 也可以按群名关键字模糊拉取`);
  lines.push(`persona recent --chat "${String(chat.name || "").replace(/"/g, '\\"').slice(0, 40)}" -n 50 --text`);
  lines.push(`# 翻页查看更多历史消息（JSON，包含 next_before 游标）`);
  lines.push(`persona messages --chat ${chatId} --limit 50`);
  lines.push(`# 查看单条消息详情或合并转发完整内容`);
  lines.push(`persona message --chat ${chatId} --id ${sampleMsgId}`);
  lines.push(`persona forward --chat ${chatId} --message ${sampleMsgId}`);
  lines.push("```");

  lines.push("");
  lines.push("## 2. 在群里回复消息（写操作：务必先草拟文本并经用户确认后再执行）");
  lines.push("```bash");
  if (!isTopicGroup) {
    lines.push(`# 向该会话发送消息（可先加 --dry-run 校验）`);
    lines.push(`persona send --chat ${chatId} --text "<确认后的回复内容>"`);
  }
  lines.push(`# 回复群里某条指定消息${isTopicGroup ? "（话题群请务必指定 --to 回复到对应话题下）" : ""}`);
  lines.push(`persona reply --chat ${chatId} --to ${sampleMsgId} --text "<确认后的回复内容>"`);
  lines.push("```");

  lines.push("");
  lines.push("## 3. 给特定人添加飞书任务 / 预约会议（写操作：务必先经用户确认后再执行）");
  lines.push("```bash");
  lines.push(`# 第一步：按姓名查询目标成员的 open_id（ou_xxx），多人可用 --queries "姓名1,姓名2"`);
  lines.push(`lark-cli contact +search-user --as user --query "<姓名>"`);
  lines.push(`# 给特定人创建飞书任务（--due 支持 date:YYYY-MM-DD 或 relative:+2d）`);
  lines.push(`lark-cli task +create --as user --summary "<任务标题>" --description "<任务背景与目标>" --assignee <ou_xxx> --due "relative:+2d"`);
  const tomorrow = localIsoDate(1);
  lines.push(`# 添加飞书日程/会议并邀请参会人（--attendee-ids 支持逗号分隔多个 ou_xxx）`);
  lines.push(`lark-cli calendar +create --as user --summary "<会议主题>" --start "${tomorrow}T10:00:00+08:00" --end "${tomorrow}T10:30:00+08:00" --attendee-ids "<ou_xxx,ou_yyy>" --description "<会议议程与背景>"`);
  lines.push("```");

  return lines.join("\n");
}

function updateShareAgentMeta() {
  const text = byId("share-agent-text").value;
  const parts = [];
  if (shareAgentState.loading) parts.push("正在补充原消息上下文…");
  else if (shareAgentState.messages.length) parts.push(`已附带 ${shareAgentState.messages.length} 条原消息`);
  parts.push(`${text.length.toLocaleString()} 字`);
  if (shareAgentState.edited) parts.push("已手动编辑");
  byId("share-agent-meta").textContent = parts.join(" · ");
  byId("share-agent-reset").hidden = !shareAgentState.edited;
}

function renderShareAgentModal({preserveUserEdit = false} = {}) {
  for (const btn of byId("share-agent-presets").querySelectorAll("button[data-share-preset]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.sharePreset === shareAgentState.preset));
  }
  const textarea = byId("share-agent-text");
  if (!preserveUserEdit || !shareAgentState.edited) {
    textarea.value = buildShareAgentText(shareAgentState);
    shareAgentState.edited = false;
  }
  updateShareAgentMeta();
}

async function openShareToAgent({kind = "chat", chatId, record = null, topic = null}) {
  if (!chatId) return;
  const version = ++shareAgentState.version;
  const chat = analysisChat({chat: chatId}) || {id: chatId, name: `会话 ${chatId.slice(-4)}`, kind: "会话"};
  const records = [...analysisHistory.records.values()]
    .filter(item => item.chat === chatId && (analysisDate === "all" || analysisRecordDay(item) === analysisDate))
    .sort(analysisOrder);

  Object.assign(shareAgentState, {
    kind, chatId, chat, record, topic, records,
    messages: [],
    loading: Boolean(live),
    edited: false,
  });

  if (kind === "topic" && topic) {
    byId("share-agent-subtitle").textContent = `${chat.name} · 话题「${topic.title}」`;
  } else if (kind === "record" && record) {
    const [, periodText] = analysisPeriod(record);
    byId("share-agent-subtitle").textContent = `${chat.name} · 对话时段 ${periodText}`;
  } else {
    byId("share-agent-subtitle").textContent = `${chat.name} · ${analysisDayLabel(analysisDate)}`;
  }

  // Seed immediately from cached detail in demo mode or already-loaded record detail.
  if (record?.detail?.messages?.length) {
    const allowedIds = kind === "topic" && topic?.message_ids?.length ? new Set(topic.message_ids) : null;
    shareAgentState.messages = allowedIds
      ? record.detail.messages.filter(m => allowedIds.has(m.id))
      : record.detail.messages;
    shareAgentState.loading = false;
  } else if (!live) {
    const demoMsgs = chats.find(c => c.id === chatId)?.messages || [];
    shareAgentState.messages = demoMsgs.slice(-15);
    shareAgentState.loading = false;
  }

  renderShareAgentModal();
  const dialog = byId("share-agent-dialog");
  if (!dialog.open) dialog.showModal();

  if (!live || !shareAgentState.loading) return;
  try {
    let fetchedMessages = [];
    if ((kind === "record" || kind === "topic") && record?.id) {
      const detail = await dashboardRequest("/api/analyses/" + encodeURIComponent(record.id));
      const all = detail?.messages || [];
      if (kind === "topic" && topic?.message_ids?.length) {
        const wanted = new Set(topic.message_ids);
        fetchedMessages = all.filter(m => wanted.has(m.id));
        if (!fetchedMessages.length) fetchedMessages = all;
      } else {
        fetchedMessages = all;
      }
    } else {
      const data = await dashboardRequest(`/api/analyses/recent-messages?${new URLSearchParams({chat: chatId, count: "15"})}`);
      fetchedMessages = data?.messages || [];
    }
    if (shareAgentState.version !== version) return;
    shareAgentState.messages = fetchedMessages;
  } catch {
    // Keep already-rendered summary and CLI instructions even if live message fetch fails.
  } finally {
    if (shareAgentState.version === version) {
      shareAgentState.loading = false;
      renderShareAgentModal({preserveUserEdit: true});
    }
  }
}

async function copyShareAgentText() {
  const text = byId("share-agent-text").value;
  if (!text.trim()) {
    showToast("没有可复制的内容");
    return;
  }
  const btn = byId("share-agent-copy");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = byId("share-agent-text");
    area.select();
    document.execCommand("copy");
  }
  btn.textContent = "已复制 ✓";
  showToast("已复制到剪贴板，可直接粘贴给任意 Agent");
  setTimeout(() => {
    if (btn.textContent === "已复制 ✓") btn.textContent = "复制内容";
  }, 1800);
}

function rememberAnalysis(record) {
  if (live && !analysisHistory.rosterLoaded && view !== "analysis") return;
  if (record.conversation) analysisHistory.chats.set(record.chat, record.conversation);
  if (record.replaced_id) analysisHistory.records.delete(record.replaced_id);
  if (Array.isArray(record.replaced_ids)) {
    for (const oldId of record.replaced_ids) analysisHistory.records.delete(oldId);
  }
  const previous = analysisHistory.records.get(record.id);
  analysisHistory.records.set(record.id, record);
  if (previous?.created_at !== record.created_at) {
    if (analysisWorkspace.chat === record.chat) analysisWorkspace.graph.dirty = true;
    if (live && (view === "analysis" || analysisHistory.rosterLoaded)) loadAnalysisRoster(true);
  }
  if (view === "analysis") renderAnalyses();
  if (selected && selected.id === record.chat && typeof syncContextIsland === "function") syncContextIsland();
}

function forgetOneAnalysis(id, chat) {
  if (!id) return;
  analysisHistory.records.delete(id);
  if (chat && analysisWorkspace.chat === chat) analysisWorkspace.graph.dirty = true;
  if (live && (view === "analysis" || analysisHistory.rosterLoaded)) loadAnalysisRoster(true);
  if (view === "analysis") renderAnalyses();
  if (selected && selected.id === record.chat && typeof syncContextIsland === "function") syncContextIsland();
}

async function mergeChatAnalyses(chatId) {
  const key = `merge:${chatId}`;
  if (!live || !chatId || analysisRuns.has(key)) return;
  const rows = [...analysisHistory.records.values()]
    .filter(record => record.chat === chatId && (analysisDate === "all" || analysisRecordDay(record) === analysisDate))
    .sort(analysisOrder);
  if (rows.length < 2) {
    showToast("当前视图不足 2 条分析记录，无需合并");
    return;
  }
  const uniqueMsgIds = new Set(rows.flatMap(row => row.message_ids || []));
  const scope = analysisDate === "all" ? "当前已加载的" : `${analysisDayLabel(analysisDate)}的`;
  if (!window.confirm(`将${scope} ${rows.length} 条分析（去重共 ${uniqueMsgIds.size} 条消息）重新合并聚合成 1 条完整分析，并替换原记录？`)) {
    return;
  }
  const current = analysisHistory;
  analysisRuns.add(key);
  renderAnalyses();
  showToast(`正在合并 ${rows.length} 条分析（共 ${uniqueMsgIds.size} 条消息）…`);
  try {
    const body = {chat: chatId, analysis_ids: rows.map(row => row.id)};
    const record = await dashboardRequest("/api/analyses/merge", body);
    if (analysisHistory === current) {
      rememberAnalysis(record);
      showToast(`已将 ${rows.length} 条记录合并为 1 条完整分析`);
    }
  } catch (error) {
    showToast("合并失败：" + agentErrorMessage(error.message));
  } finally {
    analysisRuns.delete(key);
    if (view === "analysis") renderAnalyses();
  }
}

async function deleteOneAnalysis(record) {
  if (!record?.id) return;
  const [, periodText] = analysisPeriod(record);
  if (!window.confirm(`删除这条分析记录（${periodText} · ${record.message_ids?.length || 0} 条消息）？`)) return;
  try {
    if (live) await dashboardRequest("/api/analyses/delete", {id: record.id});
    forgetOneAnalysis(record.id, record.chat);
    showToast("已删除该条分析记录");
  } catch (error) {
    showToast("删除失败：" + agentErrorMessage(error.message));
  }
}

function forgetAnalyses(chat = null) {
  const next = newAnalysisHistory();
  next.rosterLoaded = true;
  if (chat === null) {
    analysisFilter = "all";
    byId("analysis-search").value = "";
    selectAnalysisChat(null);
  } else {
    next.records = new Map([...analysisHistory.records].filter(([, record]) => record.chat !== chat));
    next.chats = new Map(analysisHistory.chats);
    next.chats.delete(chat);
    next.summaries = new Map(analysisHistory.summaries);
    next.summaries.delete(chat);
    next.pages = new Map([...analysisHistory.pages].filter(([id]) => id !== chat)
      .map(([id, state]) => [id, {...state, loading: false}]));
    if (analysisWorkspace.chat === chat) selectAnalysisChat(null);
  }
  analysisHistory = next;
  if (live) {
    for (const model of live.models.values()) {
      if (chat === null || model.id === chat) model.attention = null;
    }
    renderList();
  }
  if (view === "analysis") {
    renderAnalyses();
    loadAnalysisRoster(true);
    searchAnalysisRoster();
  } else if (view === "runtime") loadAgentPanel();
}

function setAnalysisClearMenu(open) {
  byId("analysis-clear-options").hidden = !open;
  byId("analysis-clear").setAttribute("aria-expanded", String(open));
}

async function clearAnalyses(chat = null) {
  setAnalysisClearMenu(false);
  const name = chat && analysisChat({chat})?.name;
  const scope = chat ? `「${name || "当前会话"}」的` : "所有会话的";
  if (clearingAnalyses || !window.confirm(`清空${scope}分析记录？等待中的消息会继续分析。`)) return;
  const current = analysisHistory;
  clearingAnalyses = true;
  renderAnalyses();
  try {
    const {deleted} = live ? await dashboardRequest("/api/analyses/clear", chat ? {chat} : {})
      : {deleted: [...current.records.values()].filter(row => !chat || row.chat === chat).length};
    if (analysisHistory === current) forgetAnalyses(chat);
    showToast(`已清空 ${deleted} 条分析记录`);
  } catch (error) {
    showToast("清空失败 · " + agentErrorMessage(error.message));
  } finally {
    clearingAnalyses = false;
    if (view === "analysis") renderAnalyses();
  }
}

function demoAnalysisGraph(chat, range, date) {
  const records = [...analysisHistory.records.values()].filter(record => record.chat === chat).sort((a, b) => -analysisOrder(a, b));
  const allTopics = records.flatMap(record => record.result?.topics || []);
  const originals = new Map(records.flatMap(row => (row.detail?.messages || []).map(message => [message.id, message])));
  const available_dates = [...new Set(allTopics.map(topic => topic.day))].sort().reverse();
  const end = date || available_dates[0] || localGraphDay(startTime);
  const start = new Date(end + "T12:00:00");
  if (range === "week") start.setDate(start.getDate() - 6);
  const start_date = localGraphDay(start);
  const groups = new Map(), peopleMap = new Map(), tagged = new Set();
  for (const topic of allTopics.filter(row => row.day >= start_date && row.day <= end)) {
    const id = topic.topic_key;
    if (!groups.has(id)) groups.set(id, {id, topic_key: id, start_at: topic.start_at, end_at: topic.end_at,
      source_topic_ids: [], time_spans: [], tags: [], replies: new Map(), membership: new Map(), messages: new Set(), summaries: new Set()});
    const group = groups.get(id);
    group.title = topic.title;
    group.source_topic_ids.push(topic.id);
    group.start_at = Math.min(group.start_at, topic.start_at);
    group.end_at = Math.max(group.end_at, topic.end_at);
    group.tags = [...new Set([...group.tags, ...topic.tags])];
    group.summaries.add(topic.summary);
    group.time_spans.push({start_at: topic.start_at, end_at: topic.end_at});
    for (const reply of topic.key_replies) group.replies.set(reply.message_id, reply);
    for (const message of topic.message_ids) { group.messages.add(message); tagged.add(message); }
    for (const message of topic.message_ids) {
      const row = originals.get(message);
      if (!row) continue;
      const sender = row.sender_id || row.author;
      if (!group.membership.has(sender)) group.membership.set(sender, new Set());
      group.membership.get(sender).add(message);
      if (!peopleMap.has(sender)) peopleMap.set(sender, {id: sender, sender_id: sender, author: row.author, topics: [], messages: new Set()});
      peopleMap.get(sender).messages.add(message);
    }
  }
  const topics = [...groups.values()].map(({membership, messages, summaries, replies, ...topic}) => {
    for (const [sender, ids] of membership) peopleMap.get(sender).topics.push({topic_id: topic.id, count: ids.size});
    return {...topic, summary: [...summaries].join("\n\n"), key_replies: [...replies.values()],
      message_count: messages.size, participant_count: membership.size};
  }).sort((a, b) => b.message_count - a.message_count);
  const people = [...peopleMap.values()].map(({messages, ...person}) => ({...person, total_messages: messages.size,
    overlap: person.topics.length > 1})).sort((a, b) => b.total_messages - a.total_messages);
  const edges = people.flatMap(person => person.topics.map(topic => ({source: person.id, target: topic.topic_id, weight: topic.count})));
  return {chat: analysisChat({chat}), topics, people, edges, available_dates,
    stats: {range, start_date, end_date: end, topic_count: topics.length, people_count: people.length,
      overlap_people_count: people.filter(person => person.overlap).length, tagged_messages: tagged.size}};
}

function graphQuery(chat, range, date) {
  const query = new URLSearchParams({chat, range});
  if (date) query.set("date", date);
  return query;
}

function graphNeighbors(data) {
  if (!data) return {};
  const current = data.stats.end_date;
  return {earlier: data.available_dates.find(date => date < current), later: data.available_dates.findLast(date => date > current)};
}

const CASUAL_GRAPH_KEYS = new Set(["日常闲聊", "闲聊", "闲聊杂项", "杂项闲聊"]);

function filterClusterGraph(data, {limit = 8, hideCasual = true, focus = null} = {}) {
  if (!data?.topics) return data;
  const matchesFocus = topic => focus && (topic.source_topic_ids?.includes(focus.id) ||
    (focus.topic_key ? topic.topic_key === focus.topic_key : topic.title === focus.title));
  let topics = data.topics;
  if (hideCasual) {
    const nonCasual = topics.filter(topic => !CASUAL_GRAPH_KEYS.has((topic.topic_key || "").trim()) || matchesFocus(topic));
    if (nonCasual.length) topics = nonCasual;
  }
  if (limit > 0 && topics.length > limit) {
    const picked = topics.slice(0, limit);
    const focused = focus && topics.find(matchesFocus);
    if (focused && !picked.some(t => t.id === focused.id)) picked[picked.length - 1] = focused;
    topics = picked;
  }
  const stats = {
    ...data.stats, total_tagged_messages: data.stats.tagged_messages,
    total_topic_count: data.stats.topic_count, hidden_tagged_messages: 0,
  };
  if (topics.length === data.topics.length) return {...data, stats};
  const allowed = new Set(topics.map(t => t.id));
  const edges = data.edges.filter(edge => allowed.has(edge.target));
  const people = [];
  for (const person of data.people) {
    const memberships = person.topics.filter(t => allowed.has(t.topic_id));
    if (!memberships.length) continue;
    const total = memberships.reduce((sum, t) => sum + t.count, 0);
    people.push({...person, topics: memberships, total_messages: total, overlap: memberships.length >= 2});
  }
  people.sort((a, b) => b.total_messages - a.total_messages);
  // Topic counts can overlap, so bound their sum by the number of unique tagged messages.
  const visible = Math.min(stats.total_tagged_messages, topics.reduce((sum, t) => sum + (t.message_count || 0), 0));
  return {
    ...data,
    topics,
    people,
    edges,
    stats: {
      ...stats,
      topic_count: topics.length,
      people_count: people.length,
      overlap_people_count: people.filter(p => p.overlap).length,
      tagged_messages: visible,
      hidden_tagged_messages: Math.max(0, stats.total_tagged_messages - visible),
    },
  };
}

function renderAnalysisGraph(chat, refreshEmoji = false) {
  const state = analysisWorkspace.graph;
  const {data, loading, failed} = state;
  for (const button of byId("analysis-graph-ranges").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.range === state.range));
  }
  byId("analysis-graph-date").textContent = data ? PersonaClusterGraph.dateLabel(data.stats) : state.date || "";
  const {earlier, later} = graphNeighbors(data);
  byId("analysis-date-prev").disabled = loading || !earlier;
  byId("analysis-date-next").disabled = loading || !later;
  const exportDisabled = loading || failed || !data?.topics.length;
  for (const id of ["analysis-graph-export", "analysis-graph-export-png", "analysis-graph-export-svg"]) {
    byId(id).disabled = exportDisabled;
  }
  const status = byId("analysis-graph-status");
  status.textContent = failed ? "图谱读取失败" : loading && !data ? "正在读取话题和发言人…" : "";
  status.hidden = !status.textContent;
  byId("analysis-graph-retry").hidden = !failed;
  const canvas = byId("analysis-graph-canvas");
  const limit = Number(byId("analysis-graph-limit").value || 0);
  const hideCasual = byId("analysis-graph-hide-casual").checked;
  const renderKey = `${limit}:${hideCasual}`;
  if (!data) canvas.replaceChildren();
  else if (state.rendered !== data || state.renderKey !== renderKey || refreshEmoji || !canvas.firstChild) {
    const filtered = filterClusterGraph(data, {limit, hideCasual, focus: state.focus});
    const focus = state.focus && filtered.topics.find(topic => topic.source_topic_ids?.includes(state.focus.id) ||
      (state.focus.topic_key ? topic.topic_key === state.focus.topic_key : topic.title === state.focus.title));
    state.renderer = PersonaClusterGraph.mount(canvas, filtered, {avatarUrl, richText: textWithEmoji,
      showOverlap: byId("analysis-graph-overlap").checked,
      selection: focus ? {kind: "topic", id: focus.id} : state.renderer?.selected()});
    state.focus = null;
    state.rendered = data;
    state.renderKey = renderKey;
  }
  if (state.dirty && !loading && !failed) loadAnalysisGraph(chat);
}

async function loadAnalysisGraph(chat = analysisWorkspace.chat) {
  if (!chat) return;
  const state = analysisWorkspace.graph;
  const version = ++state.version;
  state.loading = true;
  state.failed = false;
  state.dirty = false;
  const {range, date} = state;
  renderAnalysisGraph(chat);
  try {
    const data = live ? await dashboardRequest("/api/analyses/graph?" + graphQuery(chat, range, date)) : demoAnalysisGraph(chat, range, date);
    if (state.version === version) state.data = data;
  } catch {
    if (state.version === version) state.failed = true;
  } finally {
    if (state.version === version) {
      state.loading = false;
      if (analysisWorkspace.graph === state && analysisWorkspace.tab === "graph" && view === "analysis") renderAnalyses();
    }
  }
}

function changeAnalysisGraph(range, date, focus = null) {
  const state = analysisWorkspace.graph;
  if (state.range === range && state.date === date && !focus && !state.failed) return;
  Object.assign(state, {range, date, focus, data: null, failed: false, dirty: true, loading: false});
  state.version++;
  renderAnalyses();
}

function locateAnalysisTopic(record, topic) {
  selectAnalysisChat(record.chat);
  analysisWorkspace.tab = "graph";
  const stamp = topic.start_at || record.period_start;
  changeAnalysisGraph("day", topic.day || (stamp ? localGraphDay(stamp) : null), topic);
  byId("analysis-workspace-head").scrollIntoView({block: "nearest"});
}

async function exportAnalysisGraph(format = "html") {
  const state = analysisWorkspace.graph;
  const {data, renderer} = state;
  if (!data) return;
  const buttonId = format === "png" ? "analysis-graph-export-png"
    : format === "svg" ? "analysis-graph-export-svg" : "analysis-graph-export";
  const button = byId(buttonId);
  button.disabled = true;
  try {
    let blob;
    if (format === "png") {
      if (!renderer?.exportPngBlob) throw new Error("图谱尚未渲染完成");
      blob = await renderer.exportPngBlob(2);
    } else if (format === "svg") {
      if (!renderer?.exportSvgBlob) throw new Error("图谱尚未渲染完成");
      blob = await renderer.exportSvgBlob();
    } else if (live) {
      const query = graphQuery(analysisWorkspace.chat, data.stats.range, data.stats.end_date);
      query.set("format", "html");
      const response = await fetch("/api/analyses/graph?" + query, {headers: {"X-Persona-Dashboard": liveToken}, cache: "no-store"});
      if (!response.ok) throw new Error("图谱读取失败");
      blob = await response.blob();
    } else blob = new Blob([PersonaClusterGraph.offlineHtml(data)], {type: "text/html"});
    const url = URL.createObjectURL(blob);
    const link = element("a");
    link.href = url;
    link.download = `persona-graph-${data.stats.end_date}-${data.stats.range}.${format}`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`已导出 ${format.toUpperCase()}`);
  } catch (error) {
    showToast(`导出失败 · ${agentErrorMessage(error.message)}`);
  } finally {
    if (view === "analysis") renderAnalyses();
  }
}

const DEFAULT_DEMO_PROMPT = "你是会话内容分析师。按出现顺序归纳标有【新】编号的消息，概括话题、结论和待办。\n\n输出 JSON，包括总结、优先级、回复建议和 topics。每个话题包括标题、领域标签、发言要点和原文编号。";
const DEMO_SETTINGS = {
  enabled: true, include_bots: false, include_muted: false, debounce_seconds: 600, max_wait_seconds: 1800,
  context_messages: 15, max_per_hour: 60, min_messages: 1, bypass_min_for_direct: true,
  decay_step_messages: 0, min_debounce_seconds: 180, max_batch_messages: 100, reply_remind_after_hours: 2,
  provider: "magpie", providers: {
    magpie: {type: "anthropic", model: "claude-sonnet-4-5", effort: "low", base_url: "http://127.0.0.1:3425", timeout: 90},
    codex: {type: "command", model: "", command: "codex …", timeout: 240},
  },
  prompt: DEFAULT_DEMO_PROMPT, default_prompt: DEFAULT_DEMO_PROMPT, is_custom_prompt: false,
};
const SETTINGS_TOGGLES = ["enabled", "include_bots", "include_muted", "bypass_min_for_direct"];
const SETTINGS_NUMBERS = ["context_messages", "max_per_hour", "min_messages", "decay_step_messages",
  "min_debounce_seconds", "max_batch_messages", "max_wait_seconds", "reply_remind_after_hours"];
const PROVIDER_FIELDS = ["model", "timeout", "base_url", "effort"];
const settings = {
  saved: null, loading: false, saving: false, testing: false, duration: 0, resetPrompt: false,
  drafts: new Map(), catalogs: new Map(), custom: new Set(),
};
const AGENT_ERRORS = {
  invalid_agent_debounce_seconds: "静默等待时长可设为 0 到 86400 秒。",
  invalid_agent_max_wait_seconds: "单批最长等待可设为 0 到 86400 秒。",
  invalid_agent_decay_step_messages: "静默衰减步长应为 0 到 1000 的整数。",
  invalid_agent_min_debounce_seconds: "静默衰减下限可设为 0 到 86400 秒。",
  invalid_agent_context_messages: "上下文读取条数应为 1 到 200 的整数。",
  invalid_agent_max_per_hour: "每小时分析上限应为 1 到 1000 的整数。",
  invalid_agent_min_messages: "最少积累消息数应为 1 到 500 的整数。",
  invalid_agent_max_batch_messages: "单批消息上限应为 0，或 10 到 1000 的整数。",
  invalid_agent_reply_remind_after_hours: "未回复提醒阈值可设为 0 到 168 小时。",
  invalid_agent_timeout: "超时应大于 0 秒，最多 600 秒。",
  invalid_agent_model: "请填写模型 ID。",
  invalid_agent_base_url: "请填写有效的 HTTP 或 HTTPS 网关地址。",
  agent_config_in_use: "另一处正在保存设置，请稍后再试。",
  gateway_unreachable: "无法连接模型网关。",
  rate_limited: "模型网关请求过多，请稍后再试。",
  agent_command_timed_out: "模型命令运行超时。",
  agent_command_missing: "找不到配置的模型命令。",
  agent_provider_unknown: "当前提供方不可用。",
  analysis_not_json: "模型没有返回可读取的 JSON。",
  analysis_fields_missing: "模型没有返回所需的字段。",
  analysis_context_unavailable: "原消息暂时无法读取。",
  analysis_not_found: "找不到原分析记录。",
  analysis_queue_empty: "当前没有可立即分析的队列。",
  analysis_queue_busy: "这个会话已有一批消息正在分析。",
  backfill_already_running: "这个会话正在执行历史补分析。",
  invalid_backfill_range: "请选择有效的起止时间范围。",
  invalid_backfill_date: "日期格式不正确。",
  invalid_backfill_preset: "不支持的时间范围选项。",
  no_new_messages_to_analyze: "最近消息均已分析过；如需重跑请点卡片上的「重新分析」，或使用「合并分析」。",
  merge_needs_multiple_analyses: "至少需要 2 条分析记录才能合并。",
};

function agentErrorMessage(code) {
  return Object.hasOwn(AGENT_ERRORS, code) ? AGENT_ERRORS[code] : code;
}

function setting(field) {
  return byId("setting-" + field);
}

function promptIsDefault(text, defaultText) {
  return !text.trim() || text.replace(/[\r\n]+$/, "") === defaultText.replace(/[\r\n]+$/, "");
}

function settingsPatch() {
  const saved = settings.saved;
  if (!saved) return {};
  const values = {
    provider: setting("provider").value, debounce_seconds: settings.duration, prompt: setting("prompt").value,
  };
  for (const field of SETTINGS_TOGGLES) values[field] = setting(field).checked;
  for (const field of SETTINGS_NUMBERS) values[field] = setting(field).valueAsNumber;
  const changes = Object.fromEntries(Object.entries(values).filter(([field, value]) => value !== saved[field]));
  if (settings.resetPrompt && saved.is_custom_prompt) changes.prompt = values.prompt;
  if (settings.drafts.size) changes.providers = Object.fromEntries(settings.drafts);
  return changes;
}

function settingsFeedback(id, text, tone = "") {
  const note = byId(id);
  note.textContent = text;
  note.dataset.tone = tone;
}

function updateSettingsState(edited = false) {
  const unavailable = !settings.saved || settings.loading || settings.saving;
  const dirty = Boolean(Object.keys(settingsPatch()).length);
  byId("settings-fields").disabled = unavailable;
  byId("settings-save").disabled = unavailable || !dirty;
  byId("settings-save").textContent = settings.saving ? "正在保存…" : "保存设置";
  byId("settings-dirty").hidden = !dirty;
  byId("settings-try").disabled = unavailable || settings.testing;
  byId("settings-try").textContent = settings.testing ? "正在测试…" : "运行测试";
  if (edited) settingsFeedback("settings-save-status", "");
  renderDecayPreview();
  if (settings.saved) {
    const prompt = setting("prompt").value;
    const custom = prompt === settings.saved.prompt && !settings.resetPrompt ? settings.saved.is_custom_prompt
      : !promptIsDefault(prompt, settings.saved.default_prompt);
    const badge = byId("settings-prompt-badge");
    badge.hidden = false;
    badge.textContent = custom ? "自定义" : "默认";
    badge.classList.toggle("c-blue", custom);
  }
}

const AMA_RULE_DEFAULTS = {
  id: "ama", name: "问答", enabled: true, trigger: "/ama", harness: "agy", model: "", agent: "", effort: "",
  steps: [{type:"agent"}], response: "full", response_emoji: "OK", error_response: "default", send_progress: true, sandbox: "read-only", workdir: "", context_messages: 0, timeout: 180, reply_mode: "reply", reply_prefix: "",
  reply_suffix: "\n\n[消息来自AI自动回复]",
  persona_prompt: "",
  system_prompt: "你正在飞书聊天中直接回复消息。只需输出给对方看的正文，Persona 会自动发送并附加 AI 尾注，不要自行加尾注，也不要提发送消息的工具或流程。\n\n回复风格：\n- 像同事正常聊天一样直接回答，不要套用「结论/要点/建议」这类固定模板，不要写客套开场白。\n- 能一句话说清就一句话直接给答案；只有确实涉及多个独立事项或复杂排查时再自然分段或列简短要点，不使用大表格。\n- 使用提问者所用语言，严格基于被引用消息、上下文和工具查到的事实回答，不编造；信息不足时用一两句话直接问清楚缺什么即可。",
  chats: [],
};
const AMA_TEMPLATES = {
  agent: [{type:"agent"}],
  cli: [{type:"cli", command:""}],
  chain: [{type:"cli", command:"printf '%s' {query}", sample:"hello"},
          {type:"cli", command:"tr a-z A-Z", stdin:"{prev}", sample:"HELLO"}],
  branch: [{type:"decide", routes:"summary detail skip", prompt:"按请求选择简报、详报或静默跳过。"},
           {type:"agent", when:"summary", prompt:"用一句话回答。", response:"brief"},
           {type:"agent", when:"detail", prompt:"给出详细说明和依据。", response:"full"},
           {type:"text", when:"skip", prompt:"已跳过", response:"none"}],
  status: [{type:"mr_status"}],
  approve: [{type:"mr_approve"}],
  landing: [{type:"cli", command:"gh pr merge {number} --auto"}],
  merge: [{type:"cli", command:"gh pr view {number}"}],
};
const AMA_STEP_NAMES = {
  cli: "CLI 命令", agent: "Agent 执行", guard: "Agent 判断是否继续", decide: "Agent 选择分支",
  note: "Agent 补充说明", text: "生成文本", mr_status: "查询本人评审状态", mr_approve: "提交评审通过并核验",
};
const AMA_STYLES = {full:"完整回复", brief:"简略回复", none:"不回复", react:"表情回应"};
const AMA_TOOLS = {
  agy: ["agy", ["model", "agent", "effort", "sandbox"]],
  codex: ["Codex", ["model", "effort", "sandbox"]],
  claude: ["Claude", ["model", "agent", "effort", "sandbox"]],
  dsh: ["DSH", ["sandbox"]],
};
const AMA_TOOL_META = {
  agy: {
    title: "agy",
    subtitle: "Antigravity CLI · 多轮上下文",
    summary: "主力多轮引擎；只读模式禁用写文件、命令与 MCP，全权限禁 rm/mv。",
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l8 16H4l8-16z"/><circle cx="12" cy="14" r="2.2" fill="currentColor" stroke="none"/></svg>',
  },
  codex: {
    title: "Codex",
    subtitle: "Codex CLI · app-server + IM 工具",
    summary: "通过 app-server 持续保持会话，可直接调用内置 IM 工具查联系人与消息。",
    svg: '<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true"><path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/></svg>',
  },
  claude: {
    title: "Claude",
    subtitle: "Claude Code · 长文与单次推理",
    summary: "适合长文总结、代码审阅和一次性推理任务；只读模式使用 plan 权限。",
    svg: '<svg viewBox="0 0 24 24" fill="currentColor" fill-rule="nonzero" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>',
  },
  dsh: {
    title: "DSH",
    subtitle: "DeepSeek Harness · 轻量引擎",
    summary: "以 headless 模式执行单次轻量任务，权限跟随沙箱设置。",
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 9l3 3-3 3"/><path d="M13 15h4"/></svg>',
  },
};
const AMA_MAIN_TOOL_ORDER = ["agy", "codex", "claude"];
const AMA_SIDE_TOOL_ORDER = ["dsh"];
const AMA_CAPTIONS = {model: "模型", agent: "Agent", effort: "推理强度", sandbox: "沙箱"};
const AMA_SANDBOX_LABELS = {"read-only": "只读", plan: "计划只读", auto: "全权限"};
const AMA_DEMO_PERSONA_PROMPT = `你正在 Persona 的 IM 任务上下文中工作。下面的信息用于确定数据边界、目标会话和执行能力。

数据边界
- 当前 IM 数据源：{{persona_source}}
- 当前账号用户 ID：{{persona_user_id}}
- 当前账号已经固定绑定到本次 Persona 任务。所有 Persona 工具自动使用这个账号，不要自行切换账号。
- 当前读取模式：{{persona_read_mode}}
- 读取消息不会标记已读，也不会改变远端已读状态。只有用户明确要求发送、回复、回应表情或修改状态时，才调用写入工具。

任务绑定
- 当前会话：{{persona_chat}}
- 当前快捷指令：{{persona_rule}}

执行环境
- Agent 引擎：{{persona_harness}}
- 操作系统：{{persona_os}}
- 执行目录：{{persona_workdir}}

当前 IM 能力
{{persona_im_tools}}

外部工具能力
{{persona_external_tools}}

Persona 快捷指令回复要求
{{persona_configured_prompt}}`;
const AMA_DEFAULT_CONTEXT = {
  source_label: "本地飞书镜像数据库（im-shadow）",
  read_mode_label: "仅手动标记已读（Agent 读取消息不改变远端已读状态）",
  account_bound: true,
  os: "macOS",
  im_tools: [
    {name: "读取当前绑定账号", tool: "persona_im_account", group: "只读查询", summary: "确认当前绑定的飞书账号、数据源和已读策略。"},
    {name: "查找联系人", tool: "persona_im_search_contacts", group: "只读查询", summary: "按姓名、备注、拼音或邮箱在本地目录搜索，不打开会话。"},
    {name: "查找会话", tool: "persona_im_search_conversations", group: "只读查询", summary: "按名称定位私聊与群聊，仅读取本地目录。"},
    {name: "读取会话消息", tool: "persona_im_read_messages", group: "只读查询", summary: "按页读取历史消息，不触发已读回执。"},
    {name: "读取单条消息", tool: "persona_im_get_message", group: "只读查询", summary: "查看完整正文、发送人、引用关系与表情回应。"},
    {name: "发送新消息", tool: "persona_im_send_message", group: "需明确指令的写入", summary: "仅在用户明确要求发送消息时调用。"},
    {name: "回复指定消息", tool: "persona_im_reply_message", group: "需明确指令的写入", summary: "仅在用户明确要求回复指定消息或话题时调用。"},
    {name: "添加或移除表情回应", tool: "persona_im_react", group: "需明确指令的写入", summary: "仅在用户明确要求点赞或回应表情时调用。"},
  ],
  external_tools: [
    {name: "gh", kind: "本机 CLI", available: true,
      purpose: "GitHub 统一入口（PR、Issue、Actions CI/CD 与版本发布）。",
      common: "pr、issue、run、repo、release",
      rules: "外部系统查询不会替代当前 IM 的本地消息数据。"},
    {name: "lark-cli", kind: "本机 CLI", available: true,
      purpose: "飞书外部服务统一入口（邮件、日历、云文档、Drive、多维表格、会议等）。",
      common: "mail、calendar、docs、drive、base、wiki、vc",
      rules: "仅在明确涉及外部文档/日历/邮件对象时使用，高风险写入需确认。"},
  ],
  placeholders: [
    {token: "{{persona_source}}", label: "当前数据源"},
    {token: "{{persona_user_id}}", label: "当前绑定账号"},
    {token: "{{persona_read_mode}}", label: "已读保护模式"},
    {token: "{{persona_chat}}", label: "当前触发会话"},
    {token: "{{persona_rule}}", label: "当前快捷指令"},
    {token: "{{persona_harness}}", label: "执行引擎"},
    {token: "{{persona_os}}", label: "操作系统"},
    {token: "{{persona_workdir}}", label: "工作目录"},
    {token: "{{persona_im_tools}}", label: "IM 工具清单"},
    {token: "{{persona_external_tools}}", label: "外部工具说明"},
    {token: "{{persona_configured_prompt}}", label: "规则级回复要求"},
  ],
};
const AMA_ERRORS = {
  invalid_ama_auto_targets: "请选择联系人或群聊，或明确选择所有人、所有群。",
  invalid_ama_reply_delay: "未自主回复等待秒数应为 0 到 86400 的整数。",
  invalid_ama_auto_fallback: "同一场景只能启用一条通用规则（所有或排除）。",
  invalid_ama_auto_duplicate: "同一联系人或群已在其他启用的指定规则中，请检查选择范围。",
  invalid_ama_auto_senders: "请填写数字用户 ID。",
  invalid_ama_fixed_text: "请填写固定回复内容。",
  ama_auto_cancelled: "规则已停用或更改，已取消回复。",
  ama_auto_invalid_decision: "AI 判断结果无效，未发送。",

  invalid_ama_command: "请填写有效的 CLI 命令，程序名不能用变量。",
  invalid_ama_step_text: "请填写要生成的文本。",
  invalid_ama_branch: "请检查分支名。选择分支需要至少两个不同的名称，后续条件须匹配最近一次选择。",
  invalid_ama_variable: "变量无效，请检查步骤编号和变量名。",
  invalid_ama_response: "请检查回复方式和表情名称。",
  invalid_ama_steps: "请重新选择步骤模板，检查步骤顺序。",
  invalid_ama_trigger: "唤醒词不能为空，也不能含有空格。",
  invalid_ama_duplicate_rule_id: "规则 ID 有重复。",
  invalid_ama_reply_length: "请缩短前后缀，给答复正文留出空间。",
  invalid_ama_allowed_chats: "请检查会话白名单中的数字 ID。",
  invalid_ama_excluded_chats: "请检查排除会话中的数字 ID。",
  invalid_ama_rule_chats: "请检查规则里限定的会话 ID。",
  invalid_ama_query: "请输入一个问题。",
  invalid_ama_chat: "上下文会话不可用。",
  invalid_ama_rule_id: "这条已保存的规则已删除，请重新选择。",
  invalid_ama_workdir: "工作目录须留空，或填写以 / 或 ~/ 开头的绝对路径。",
  ama_workdir_unavailable: "配置的工作目录不存在或不是文件夹。",
  ama_timeout: "执行超时。",
  ama_interrupted: "执行中断。",
  ama_stopped: "已在话题中通过 /stop 手动停止，未发送最终回复。",
  ama_session_not_found: "未找到可续接的历史会话。",
  ama_native_disconnected: "本机 Agent 会话连接已断开。",
  ama_context_unavailable: "暂时读不到这段会话的上下文。",
  thread_not_in_chat_or_unavailable: "回复所引用的话题不属于当前会话，或本地数据库暂时没有这个话题。消息没有发送，详情已保留在执行记录中。",
  ama_reply_unconfirmed: "没有收到可确认的发送回执。",
  ama_empty_output: "运行工具没有返回答复。",
};
const ama = {
  saved: null, draft: null, current: null, harnesses: [], chats: [],
  personaPromptDefault: AMA_DEMO_PERSONA_PROMPT,
  personaContext: AMA_DEFAULT_CONTEXT,
  historyChats: [], allHistoryChats: [], selectedHistoryChat: null, historyStatusFilter: "",
  historyRows: [], historyLimit: 30, cursor: null, historyVersion: 0, historyAllExpanded: false,
  loading: false, saving: false, testing: false, detecting: false, loadingRuns: false, reloadRuns: false,
  expandSteps: false,
};
const amaGlobalInputs = [...document.querySelectorAll("[data-ama-global]")];
const amaRuleInputs = [...document.querySelectorAll("[data-ama-rule]")];
const amaRule = () => ama.draft?.rules.find(rule => rule.id === ama.current);
const amaChatsField = () => ama.draft.chat_scope === "denylist" ? "excluded_chats" : "allowed_chats";
const amaChatIds = value => [...new Set(value.split(/[\s,，、]+/u).filter(Boolean))];
const amaError = code => AMA_ERRORS[code] || agentErrorMessage(code);
const amaToolTitle = id => AMA_TOOL_META[id]?.title || AMA_TOOLS[id]?.[0] || id;
const amaIsSimpleAgentRule = rule => Boolean(rule && rule.steps?.length === 1 && rule.steps[0].type === "agent" && !(rule.steps[0].prompt || "").trim() && !rule.steps[0].response && !rule.steps[0].when);

function amaInputValue(input) {
  if (input.type === "checkbox") return input.checked;
  if (input.type === "number") return input.valueAsNumber;
  return input.value;
}

function setAmaInput(input, value) {
  if (input.type === "checkbox") input.checked = value;
  else input.value = value ?? "";
  if (input.tagName === "SELECT") window.syncGlassSelects?.();
}

function formatAmaTime(stamp) {
  if (!stamp) return "";
  const date = new Date(stamp);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const time = date.toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"});
  if (sameDay) return "今天 " + time;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天 " + time;
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? `${monthDay} ${time}` : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${time}`;
}

function renderAmaSummaryPills() {
  if (!ama.draft) return;
  const enabled = Boolean(ama.draft.enabled);
  const activeCount = ama.draft.rules.filter(rule => rule.enabled).length;
  const countPill = byId("ama-rule-count-pill");
  if (countPill) countPill.textContent = `${activeCount} / ${ama.draft.rules.length}`;
  const master = byId("ama-master-toggle");
  if (master) {
    master.checked = enabled;
    master.title = enabled ? "快捷指令总开关：已开启" : "快捷指令总开关：已暂停";
  }
  const policyLabels = {self_only: "仅自己", allowlist: "白名单", anyone: "所有人"};
  const scopeLabels = {all: "全部会话", allowlist: `仅 ${ama.draft.allowed_chats?.length || 0} 个会话`, denylist: `排除 ${ama.draft.excluded_chats?.length || 0} 个会话`};
  const chip = byId("ama-global-summary-chip");
  if (chip) {
    const prefix = enabled ? "⚙" : "⏸ 已暂停 ·";
    chip.textContent = `${prefix} ${policyLabels[ama.draft.sender_policy] || "仅自己"} · ${scopeLabels[ama.draft.chat_scope] || "全部会话"} · ${ama.draft.max_per_hour || 30}/h`;
  }
}

function renderAmaState(edited = false) {
  if (!ama.draft) return;
  const dirty = JSON.stringify(ama.saved) !== JSON.stringify(ama.draft);
  const save = byId("ama-save");
  const test = byId("ama-test");
  const saveBar = byId("ama-save-bar");
  const dirtyLabel = byId("ama-dirty");
  const dirtyDot = byId("ama-dirty-dot");
  const discard = byId("ama-discard");
  const globalSave = byId("ama-global-save");
  const globalDiscard = byId("ama-global-discard");
  const globalHint = byId("ama-global-save-hint");

  save.disabled = !dirty || ama.saving;
  save.textContent = ama.saving ? "正在保存…" : "保存配置";
  dirtyLabel.hidden = !dirty;
  if (dirtyDot) dirtyDot.hidden = !dirty;
  if (discard) discard.hidden = !dirty || ama.saving;

  if (globalSave) {
    globalSave.disabled = !dirty || ama.saving;
    globalSave.textContent = ama.saving ? "正在保存…" : "保存全局设置";
  }
  if (globalDiscard) globalDiscard.hidden = !dirty || ama.saving;
  if (globalHint) globalHint.textContent = dirty ? "存在未保存的修改" : "当前配置已生效";

  byId("ama-fields").disabled = ama.saving;
  byId("ama-advanced-fields").disabled = ama.saving;
  test.disabled = ama.testing || (!byId("ama-test-rule").value && !amaRule());
  test.textContent = ama.testing ? "正在试跑…" : "运行试跑";
  renderAmaSummaryPills();
  if (edited) settingsFeedback("ama-save-status", "");
  const statusText = byId("ama-save-status")?.textContent?.trim();
  if (saveBar) saveBar.hidden = !dirty && !ama.saving && !statusText;
}

function renderAmaChats(id, inputId, values, change) {
  const list = byId(id);
  const input = byId(inputId);
  input.value = values.join(", ");
  list.hidden = !ama.chats.length;
  list.replaceChildren(...ama.chats.map(chat => {
    const label = element("label", "ama-chat-check");
    const toggle = element("input");
    toggle.type = "checkbox";
    toggle.value = chat.id;
    toggle.checked = values.includes(chat.id);
    toggle.addEventListener("change", () => {
      const ids = new Set(amaChatIds(input.value));
      if (toggle.checked) ids.add(chat.id);
      else ids.delete(chat.id);
      input.value = [...ids].join(", ");
      change([...ids]);
      renderAmaState(true);
    });
    const title = element("span", "", chat.name);
    title.title = chat.name + " · " + chat.kind;
    const badge = element("small", "", chat.kind + (chat.pinned ? " · 置顶" : ""));
    label.append(toggle, title, badge);
    return label;
  }));
}

function updateAmaChatIds(inputId, checksId, change) {
  const ids = amaChatIds(byId(inputId).value);
  for (const checkbox of byId(checksId).querySelectorAll("input")) checkbox.checked = ids.includes(checkbox.value);
  change(ids);
  renderAmaState(true);
}

function renderAmaPermissions() {
  const config = ama.draft;
  byId("ama-senders-field").hidden = config.sender_policy !== "allowlist";
  byId("ama-global-chats").hidden = config.chat_scope === "all";
  const field = amaChatsField();
  byId("ama-global-chat-label").textContent = field === "excluded_chats" ? "排除的会话" : "允许的会话";
  renderAmaChats("ama-global-chat-checks", "ama-global-chat-ids", config[field], value => { config[field] = value; });
}

function renderAmaContextOverview() {
  const ctx = ama.personaContext || AMA_DEFAULT_CONTEXT;
  const metaList = byId("ama-ctx-im-meta");
  const rows = [
    ["数据源", ctx.source_label],
    ["已读保护", ctx.read_mode_label],
    ["会话续接", "同一会话自动保持上下文 3 天，闲置过期后新建，也可用 --continue 续接。"],
    ["运行环境", ctx.os || "本机"],
  ];
  metaList.replaceChildren(...rows.map(([k, v]) => {
    const row = element("div", "ama-kv-row");
    row.append(element("dt", "", k), element("dd", "", v));
    return row;
  }));

  const extHost = byId("ama-ctx-ext-tools");
  extHost.replaceChildren(...(ctx.external_tools || []).map(tool => {
    const box = element("div", "ama-ext-item");
    const head = element("div", "ama-ext-head");
    head.append(
      element("strong", "", tool.name + " · " + tool.kind),
      element("span", "ama-status-badge" + (tool.available ? " ok" : ""), tool.available ? "本机可用" : "未检测到"),
    );
    box.append(head, element("p", "", tool.purpose));
    if (tool.common) box.append(element("small", "", "覆盖范围：" + tool.common));
    return box;
  }));

  const imHost = byId("ama-ctx-im-tools");
  const groups = new Map();
  for (const item of (ctx.im_tools || [])) {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  }
  imHost.replaceChildren(...[...groups].map(([groupName, items]) => {
    const bucket = element("div", "ama-tool-bucket");
    bucket.append(element("h5", "", `${groupName}（${items.length} 项）`));
    const ul = element("div", "ama-tool-items");
    for (const item of items) {
      const row = element("div", "ama-tool-item");
      row.append(element("strong", "", item.name), document.createTextNode(item.summary));
      ul.append(row);
    }
    bucket.append(ul);
    return bucket;
  }));

  const varHost = byId("ama-ctx-placeholders");
  varHost.replaceChildren(...(ctx.placeholders || []).map(item => {
    const chip = element("span", "ama-var-chip");
    chip.append(element("code", "", item.token), document.createTextNode(item.label));
    return chip;
  }));
}

function renderAmaPersonaPromptBadge() {
  const rule = amaRule();
  const badge = byId("ama-persona-prompt-badge");
  const reset = byId("ama-persona-prompt-reset");
  if (!rule || !badge || !reset) return;
  const defaultText = (ama.personaPromptDefault || AMA_DEMO_PERSONA_PROMPT).trim();
  const custom = Boolean((rule.persona_prompt || "").trim()) && rule.persona_prompt.trim() !== defaultText;
  badge.textContent = custom ? "已自定义" : "默认模板";
  badge.classList.toggle("c-blue", custom);
  reset.disabled = !custom;
}

function renderAmaHarnesses() {
  const byTool = new Map(ama.harnesses.filter(item => item.id !== "gemini").map(item => [item.id, item]));
  const ordered = [...AMA_MAIN_TOOL_ORDER, ...AMA_SIDE_TOOL_ORDER].map(id => byTool.get(id)).filter(Boolean);
  const usageCounts = new Map();
  for (const r of (ama.draft?.rules || [])) {
    usageCounts.set(r.harness, (usageCounts.get(r.harness) || 0) + 1);
  }

  const renderCard = harness => {
    const meta = AMA_TOOL_META[harness.id] || {title: harness.name, subtitle: harness.id, summary: harness.notes || "", svg: ""};
    const count = usageCounts.get(harness.id) || 0;
    const card = element("div", "ama-harness" + (count > 0 ? " is-in-use" : ""));
    card.dataset.harness = harness.id;
    card.title = [harness.binary ? "路径：" + harness.binary : "", harness.notes].filter(Boolean).join("\n");

    const top = element("div", "ama-harness-top");
    const icon = element("span", "ama-harness-icon");
    icon.dataset.tool = harness.id;
    icon.innerHTML = meta.svg;
    const titleBox = element("div", "ama-harness-title");
    const titleRow = element("div", "ama-harness-title-row");
    titleRow.append(element("strong", "", meta.title));
    if (count > 0) titleRow.append(element("span", "ama-harness-usage num", `${count} 条规则`));
    titleBox.append(titleRow, element("span", "ama-harness-sub", meta.subtitle));
    top.append(icon, titleBox);

    const statusLine = element("div", "ama-harness-meta");
    const statusText = harness.available ? "已就绪" : harness.binary ? "无法启动" : "未安装";
    const statusCls = harness.available ? " ok" : harness.binary ? " warn" : "";
    statusLine.append(element("span", "ama-status-badge" + statusCls, statusText));
    if (harness.version) {
      const ver = harness.version.replace(/^[a-zA-Z0-9_-]+\s+/, "").slice(0, 28);
      statusLine.append(element("span", "num", ver));
    }

    const desc = element("p", "ama-harness-desc", meta.summary || harness.notes || "");
    const tags = element("span", "ama-tags");
    for (const cap of harness.capabilities) tags.append(element("span", "ama-cap-tag", AMA_CAPTIONS[cap] || cap));

    card.append(top, statusLine, desc, tags);
    return card;
  };

  byId("ama-harnesses").replaceChildren(...ordered.map(renderCard));

  // 同步规则编辑器第一屏的「执行引擎」分段胶囊
  const pillHost = byId("ama-engine-pills");
  if (pillHost) {
    pillHost.replaceChildren(...ordered.map(harness => {
      const btn = element("button", "ama-seg-pill");
      btn.type = "button";
      btn.dataset.engineVal = harness.id;
      const unavailable = live && !harness.available;
      btn.disabled = unavailable;
      btn.title = unavailable
        ? `${amaToolTitle(harness.id)}（本机未就绪）`
        : `${amaToolTitle(harness.id)} · ${AMA_TOOL_META[harness.id]?.subtitle || ""}`;
      const dot = element("span", "ama-engine-dot" + (harness.available ? "" : " off"));
      btn.append(dot, document.createTextNode(amaToolTitle(harness.id)));
      btn.addEventListener("click", () => {
        const rule = amaRule();
        if (!rule || ama.saving || btn.disabled) return;
        rule.harness = harness.id;
        const sel = byId("ama-rule-editor").querySelector('[data-ama-rule="harness"]');
        if (sel) sel.value = harness.id;
        renderAmaRuleList();
        renderAmaHarnesses();
        renderAmaState(true);
      });
      return btn;
    }));
  }
  renderAmaCommand();
}

function renderAmaRuleList() {
  byId("ama-rule-list").replaceChildren(...ama.draft.rules.map(rule => {
    const button = element("button", "ama-rule" + (rule.enabled ? "" : " is-disabled"));
    button.type = "button";
    button.setAttribute("aria-pressed", String(rule.id === ama.current));
    const top = element("div", "ama-rule-top");
    const ident = element("span", "ama-rule-ident");
    ident.append(
      element("span", "ama-rule-trigger", rule.trigger || "待填写"),
      element("span", "ama-rule-name", rule.name || "未命名规则"),
    );
    const dot = element("span", "ama-rule-dot" + (rule.enabled ? " on" : ""));
    dot.title = rule.enabled ? "已启用" : "已停用";
    top.append(ident, dot);
    const meta = element("span", "ama-rule-meta", [
      amaToolTitle(rule.harness),
      AMA_SANDBOX_LABELS[rule.sandbox] || rule.sandbox,
      rule.steps?.length > 1 ? `${rule.steps.length} 步流程` : (AMA_STYLES[rule.response] || rule.response),
      rule.enabled ? "" : "已停用",
    ].filter(Boolean).join(" · "));
    button.append(top, meta);
    button.addEventListener("click", () => {
      ama.current = rule.id;
      ama.expandSteps = false;
      renderAmaEditor();
      byId("ama-rule-list").querySelector('[aria-pressed="true"]')?.focus();
    });
    return button;
  }));
}

function quoteAmaArg(value) {
  return /^[A-Za-z0-9_./:=-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function amaCommand(rule, harness) {
  const binary = harness?.binary || rule.harness;
  const readonly = rule.sandbox !== "auto";
  const workdir = (rule.workdir || "").trim() || "<临时目录>";
  const args = [binary];
  const option = (flag, field) => { if (rule[field]) args.push(flag, rule[field]); };
  switch (rule.harness) {
    case "agy":
      args.push("--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
        readonly ? "--sandbox" : "--dangerously-skip-permissions",
        "--print-timeout", "0s",
        "--settings", readonly ? "<只读权限>" : "<禁 rm/mv 权限>");
      option("--model", "model");
      option("--agent", "agent");
      option("--effort", "effort");
      break;
    case "codex":
      args.push("app-server");
      return quoteAmaArg(binary) + " app-server · " + (readonly ? "只读" : "本机全权限") +
        " · " + (rule.model || "默认模型") + (rule.effort ? " · " + rule.effort : "") + " · " + workdir + "（试跑使用独立 exec）";

    case "claude":
      args.push("-p", "--output-format", "text", "--disable-slash-commands", "--no-session-persistence");
      if (readonly) args.push("--permission-mode", "plan");
      else args.push("--dangerously-skip-permissions", "--disallowedTools", "Bash(rm:*)", "Bash(mv:*)");
      option("--model", "model");
      option("--agent", "agent");
      option("--effort", "effort");
      if (rule.system_prompt) args.push("--append-system-prompt=<系统提示词>");
      break;
    case "dsh":
      args.push("--profile", "headless", "--json", "--permission-mode", readonly ? "read-only" : "workspace-write", "-");
      break;
  }
  const prefix = (rule.workdir || "").trim() && rule.harness !== "codex" ? "cd " + quoteAmaArg(workdir) + " && " : "";
  return prefix + args.map(quoteAmaArg).join(" ") + (rule.harness === "agy" ? " < '提示词.jsonl'" : " < '提示词.txt'");
}

function refreshAmaSteps() {
  renderAmaSteps();
  renderAmaCommand();
  renderAmaState(true);
}

function renderAmaSteps() {
  const steps = amaRule().steps;
  const box = byId("ama-step-list");
  box.replaceChildren();
  byId("ama-add-step").disabled = steps.length >= 32;
  const source = byId("ama-step-source");
  source.replaceChildren(new Option("复用其他规则的步骤", ""));
  ama.draft.rules.forEach((rule, i) => {
    if (rule.id === ama.current) return;
    rule.steps.forEach((s, j) => source.add(new Option(rule.trigger + " · " + (j+1) + " · " + AMA_STEP_NAMES[s.type], i + ":" + j)));
  });
  byId("ama-step-reuse").hidden = source.options.length < 2;
  byId("ama-reuse-step").disabled = true;
  source.onchange = () => { byId("ama-reuse-step").disabled = !source.value || steps.length >= 32; };
  byId("ama-reuse-step").onclick = () => {
    const [i, j] = source.value.split(":").map(Number);
    steps.push(structuredClone(ama.draft.rules[i].steps[j]));
    refreshAmaSteps();
  };
  let hasBranch = false;
  steps.forEach((step, index) => {
    const card = element("div", "ama-step");
    const head = element("div", "ama-step-head");
    const heading = element("strong", "", (index+1) + " · " + AMA_STEP_NAMES[step.type]);
    head.append(heading);
    function action(name, disabled, change) {
      const button = element("button", "workbench-action", name);
      button.type = "button";
      button.disabled = disabled;
      button.onclick = () => { change(); refreshAmaSteps(); };
      head.append(button);
    }
    function move(to) { steps.splice(to, 0, steps.splice(index, 1)[0]); }
    if (step.type.startsWith("mr_")) {
      action("改为 CLI", false, () => {
        const action = step.type === "mr_status" ? "review-status" : "approve";
        steps[index] = {...step, type:"cli", command:"mr-cli --no-auto-upgrade code mr " + action + " --mr-id {mr_id}"};
      });
      head.lastElementChild.title = "转为可编辑命令。通用 CLI 不含内置的去重与回查逻辑。";
    }
    action("上移", index === 0, () => move(index-1));
    action("下移", index === steps.length-1, () => move(index+1));
    action("复制", steps.length >= 32, () => steps.splice(index+1, 0, structuredClone(step)));
    action("移除", steps.length === 1, () => steps.splice(index, 1));
    card.append(head);
    const footer = element("div", "ama-step-footer");
    function field(parent, key, caption, placeholder, choices) {
      const label = element("label", parent === card ? "settings-field" : "", caption);
      const input = element(choices ? "select" : ["prompt","command"].includes(key) ? "textarea" : "input", "workbench-input");
      input.dataset.stepField = key;
      if (choices) {
        for (const [value, name] of Object.entries(choices)) input.add(new Option(name, value));
      } else {
        input.placeholder = placeholder;
        input.maxLength = 8000;
        input.rows = 2;
      }
      input.value = step[key] || "";
      input.oninput = () => {
        if (input.value) step[key] = input.value;
        else delete step[key];
        renderAmaCommand();
        renderAmaState(true);
      };
      label.append(input);
      parent.append(label);
    }
    if (step.type === "cli") {
      field(card, "command", "程序和参数", "例如 printf '%s' {query}");
      field(card, "stdin", "标准输入", "可选，例如 {prev} 或 {step1.data}");
      field(card, "sample", "试跑模拟输出", "可选，供后续步骤读取");
    } else if (step.type.startsWith("mr_")) {
      card.append(element("small", "", "引用含单个 Bits MR 链接的消息，或在指令后粘贴链接。" +
        (step.type === "mr_approve" ? "此动作自带查重和回查，改为 CLI 后需自行配置。" : "")));
    } else {
      if (step.type === "decide") field(card, "routes", "可选分支 · 空格隔开", "run skip");
      field(card, "prompt", step.type === "text" ? "文本模板" : "本步附加要求（可选）", "可使用 {query}、{prev} 或 {step1}");
    }
    if (step.type === "decide") hasBranch = true;
    else if (hasBranch || step.when) field(footer, "when", "仅此分支", "留空则始终执行");
    field(footer, "response", "最终回复", "", {"":"沿用规则默认", ...AMA_STYLES});
    card.append(footer);
    box.append(card);
  });
}

function renderAmaDisclosureSummaries(rule) {
  if (!rule) return;
  const effortMap = {"": "默认推理", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max"};
  const modelParts = [
    rule.model ? rule.model : "默认模型",
    effortMap[rule.effort || ""] || rule.effort,
    `上下文 ${rule.context_messages ?? 0} 条`,
    `${rule.timeout ?? 180}s`,
  ];
  if (rule.workdir) modelParts.push("指定目录");
  const mSum = byId("ama-summary-model");
  if (mSum) mSum.textContent = modelParts.join(" · ");

  const errMap = {default: "失败跟随全局", none: "失败静默", brief: "失败简报", full: "失败详报"};
  const replyParts = [
    rule.chats?.length ? `限定 ${rule.chats.length} 个会话` : "跟随全局会话",
    errMap[rule.error_response || "default"] || "失败跟随全局",
  ];
  if ((rule.reply_prefix || "").trim() || (rule.reply_suffix || "").trim()) replyParts.push("含前后缀");
  const rSum = byId("ama-summary-reply");
  if (rSum) rSum.textContent = replyParts.join(" · ");

  const defaultText = (ama.personaPromptDefault || AMA_DEMO_PERSONA_PROMPT).trim();
  const customPrompt = Boolean((rule.persona_prompt || "").trim()) && rule.persona_prompt.trim() !== defaultText;
  const pSum = byId("ama-summary-prompt");
  if (pSum) pSum.textContent = customPrompt ? "已自定义 System Prompt" : "默认模板 · 自动注入 IM 边界";
}

function renderAmaCommand() {
  const rule = amaRule();
  const harness = ama.harnesses.find(item => item.id === rule?.harness);
  for (const button of document.querySelectorAll("#ama-engine-pills .ama-seg-pill")) {
    const info = ama.harnesses.find(item => item.id === button.dataset.engineVal);
    button.disabled = !rule || (live && !info?.available);
    button.setAttribute("aria-pressed", String(button.dataset.engineVal === rule?.harness));
  }
  const caps = harness?.capabilities || [];
  for (const button of document.querySelectorAll("#ama-sandbox-pills .ama-seg-pill")) {
    button.disabled = !rule || !caps.includes("sandbox");
    button.setAttribute("aria-pressed", String(button.dataset.sandboxVal === rule?.sandbox));
  }
  if (!rule) return;
  byId("ama-editor-trigger").textContent = rule.trigger || "待填写";
  byId("ama-editor-name").textContent = rule.name || "未命名规则";
  const wsChip = byId("ama-ws-summary-chip");
  if (wsChip) {
    wsChip.textContent = `${amaToolTitle(rule.harness)} · ${AMA_SANDBOX_LABELS[rule.sandbox] || rule.sandbox}`;
  }
  const steps = rule.steps;
  const hasAgent = steps.some(s => ["agent","note","decide","guard"].includes(s.type));
  const local = steps.some(s => ["cli","mr_status","mr_approve"].includes(s.type));
  const showSteps = ama.expandSteps || !amaIsSimpleAgentRule(rule);
  byId("ama-steps-box").hidden = !showSteps;
  byId("ama-simple-prompt-box").hidden = !hasAgent;
  byId("ama-task-card-title").textContent = showSteps ? `指令与执行流程（${steps.length} 步）` : "核心指令与回复要求";
  const toggleStepsBtn = byId("ama-toggle-steps");
  if (toggleStepsBtn) {
    toggleStepsBtn.textContent = showSteps
      ? (amaIsSimpleAgentRule(rule) ? "收起步骤编排" : `共 ${steps.length} 步`)
      : "编排多步流程";
    toggleStepsBtn.disabled = !amaIsSimpleAgentRule(rule);
  }

  byId("ama-local-hint").hidden = !local;
  byId("ama-step-preview").textContent = "流程：" + steps.map(s => (s.when ? "["+s.when+"] " : "") + AMA_STEP_NAMES[s.type]).join(" → ");
  byId("ama-prompt-hint").textContent = hasAgent
    ? "直接定义此唤醒词的行为风格与输出约束，会注入到系统提示词中。"
    : "当前流程不含 Agent 步骤，添加 Agent 步骤后指令要求才会生效。";
  for (const input of amaRuleInputs) {
    if (["model", "agent", "effort", "sandbox"].includes(input.dataset.amaRule)) {
      input.disabled = !caps.includes(input.dataset.amaRule);
    }
  }
  byId("ama-sandbox-warning").hidden = local || !(rule.sandbox === "auto" && ama.draft?.sender_policy !== "self_only");
  const emojiField = byId("ama-emoji-field");
  if (emojiField) emojiField.hidden = rule.response !== "react";
  const topicHint = byId("ama-topic-hint");
  if (rule.reply_mode === "chat") {
    topicHint.textContent = "话题群会自动回退发到触发指令所在的话题；过程消息始终发在触发消息话题内。";
    topicHint.hidden = false;
  } else if (rule.reply_mode === "thread") {
    topicHint.textContent = "群聊中会为原消息新建话题回复；私聊不支持话题时自动回退为引用回复。";
    topicHint.hidden = false;
  } else {
    topicHint.hidden = true;
  }
  renderAmaPersonaPromptBadge();
  renderAmaDisclosureSummaries(rule);
  const commands = {
    mr_status: "mr-cli code mr review-status --mr-id <MR ID>",
    mr_approve: "mr-cli code mr approve --mr-id <MR ID> → 回查状态",
  };
  byId("ama-command-preview").textContent = steps.map((step, index) =>
    (index+1) + ". " + (step.when ? "["+step.when+"] " : "") +
    (commands[step.type] || (step.type === "cli" ? step.command || "待填写命令" : step.type === "text"
      ? step.prompt : AMA_STEP_NAMES[step.type] + " · " + amaCommand(rule, harness)))).join("\n");
  if (!hasAgent) {
    byId("ama-command-note").textContent = "当前步骤不调用模型。";
    return;
  }
  const fallback = rule.harness === "agy" && !harness?.available && live
    ? "当前 agy 不可用，运行时会自动尝试 Codex。" : "";
  byId("ama-command-note").textContent = [harness?.notes, fallback].filter(Boolean).join(" ");
}

function renderAmaEditor() {
  const rule = amaRule();
  const editor = byId("ama-rule-editor");
  editor.hidden = editor.disabled = !rule;
  byId("ama-no-rule").hidden = Boolean(rule);
  renderAmaRuleList();
  if (rule) {
    const ordered = [...AMA_MAIN_TOOL_ORDER, ...AMA_SIDE_TOOL_ORDER]
      .map(id => ama.harnesses.find(h => h.id === id))
      .filter(Boolean);
    editor.querySelector('[data-ama-rule="harness"]').replaceChildren(
      ...ordered.map(harness => new Option(
        amaToolTitle(harness.id) + (AMA_SIDE_TOOL_ORDER.includes(harness.id) ? "（侧边工具）" : ""),
        harness.id,
      )));
    for (const input of amaRuleInputs) {
      const value = input.dataset.amaRule === "persona_prompt"
        ? (rule.persona_prompt || ama.personaPromptDefault || AMA_DEMO_PERSONA_PROMPT)
        : rule[input.dataset.amaRule];
      setAmaInput(input, value);
    }
    renderAmaSteps();
    renderAmaChats("ama-rule-chat-checks", "ama-rule-chat-ids", rule.chats, value => { rule.chats = value; });
  }
  renderAmaCommand();
  renderAmaState();
}

function applyAmaConfig(config, harnesses = ama.harnesses, chats = ama.chats,
                        personaPromptDefault = ama.personaPromptDefault,
                        personaContext = ama.personaContext) {
  ama.saved = config;
  ama.draft = structuredClone(config);
  ama.harnesses = harnesses.filter(item => item.id !== "gemini");
  ama.chats = chats;
  ama.personaPromptDefault = personaPromptDefault || ama.personaPromptDefault || AMA_DEMO_PERSONA_PROMPT;
  ama.personaContext = personaContext || ama.personaContext || AMA_DEFAULT_CONTEXT;
  if (!amaRule()) ama.current = config.rules[0]?.id;
  for (const input of amaGlobalInputs) {
    const value = config[input.dataset.amaGlobal];
    setAmaInput(input, Array.isArray(value) ? value.join("\n") : value);
  }
  const pickers = [
    ["ama-test-rule", "当前正在编辑的规则", config.rules.map(rule => new Option(rule.trigger + " · " + rule.name, rule.id))],
    ["ama-test-chat", "不读取会话上下文", chats.map(chat => new Option(chat.name + "（" + chat.kind + "）", chat.id))],
  ];
  for (const [id, placeholder, options] of pickers) {
    const picker = byId(id);
    const selected = picker.value;
    picker.replaceChildren(new Option(placeholder, ""), ...options);
    picker.value = options.some(option => option.value === selected) ? selected : "";
  }
  renderAmaContextOverview();
  renderAmaPermissions();
  renderAmaHarnesses();
  renderAmaEditor();
}

function amaDemoHistory() {
  const now = Date.now();
  const mins = m => now - m * 60_000;
  return {
    chats: [
      {chat: "7001", name: "产品研发核心群", kind: "普通群", total: 3, running: 1, errors: 0, latest: mins(3)},
      {chat: "7002", name: "林溪", kind: "私聊", total: 2, running: 0, errors: 0, latest: mins(48)},
      {chat: "7003", name: "发布值班群", kind: "话题群", total: 2, running: 0, errors: 1, latest: mins(190)},
    ],
    runs: [
      {
        trigger_message_id: "demo-101", chat: "7001", rule_id: "ama", trigger: "/ama", harness: "agy",
        model: "gemini-3.5-pro", query: "核对本周发布清单里还没合入的 MR", sender_name: "我",
        status: "running", reply_mode: "reply", session_mode: "resume", session_id: "agy-conv-demo1",
        created_at: mins(3), duration_ms: null, reply_text: null, error: null,
        command_preview: "agy --input-format stream-json ...",
        steps: [
          {kind: "status", text: "已接收任务", created_at: mins(3), delivery: null},
          {kind: "commentary", text: "正在查询群内最近的发布链接与 MR 状态…", created_at: mins(2), delivery: "verified"},
        ],
      },
      {
        trigger_message_id: "demo-100", chat: "7001", rule_id: "ama", trigger: "/ama", harness: "agy",
        model: "gemini-3.5-pro", query: "把上午评审会大家确认的 3 条结论整理成一句话同步", sender_name: "我",
        status: "done", reply_mode: "reply", session_mode: "new", session_id: "agy-conv-demo1",
        created_at: mins(65), duration_ms: 8400,
        reply_text: "上午评审会确认了三点：1）灰度放量推迟到周四上午；2）评论页热区对齐先修 iOS 端；3）今晚 8 点前完成埋点验收。",
        error: null, command_preview: "agy --input-format stream-json ...",
        steps: [
          {kind: "status", text: "已接收任务", created_at: mins(65), delivery: null},
          {kind: "commentary", text: "已读取最近 20 条群消息，正在汇总结论", created_at: mins(65), delivery: "verified"},
        ],
      },
      {
        trigger_message_id: "demo-099", chat: "7001", rule_id: "codex", trigger: "/codex", harness: "codex",
        model: "gpt-5.3-codex", query: "查一下昨天提到的崩溃堆栈属于哪个模块", sender_name: "我",
        status: "done", reply_mode: "reply", session_mode: "new", session_id: "codex-thread-demo",
        created_at: mins(140), duration_ms: 14200,
        reply_text: "堆栈指向评论列表的图片解码缓存回收逻辑，问题出现在并发复用同一个解码缓冲区时。",
        error: null, command_preview: "codex app-server · 新会话",
        steps: [
          {kind: "status", text: "已接收任务", created_at: mins(140), delivery: null},
          {kind: "tool", text: "正在调用工具", created_at: mins(140), delivery: null},
        ],
      },
      {
        trigger_message_id: "demo-201", chat: "7002", rule_id: "ama", trigger: "/ama", harness: "codex",
        model: "gpt-5.3-codex", query: "帮我找一下林溪上周发过的设计稿链接", sender_name: "我",
        status: "done", reply_mode: "reply", session_mode: "resume", session_id: "codex-dm-demo",
        created_at: mins(48), duration_ms: 5600,
        reply_text: "找到了上周四 16:22 的链接：Persona 快捷指令改版草案（Figma），已附在原消息上下文中。",
        error: null, command_preview: "codex app-server · 续接会话",
        steps: [
          {kind: "status", text: "已接收任务", created_at: mins(48), delivery: null},
          {kind: "commentary", text: "正在搜索私聊历史中的链接消息", created_at: mins(48), delivery: "verified"},
        ],
      },
      {
        trigger_message_id: "demo-200", chat: "7002", rule_id: "ama", trigger: "/ama", harness: "codex",
        model: "gpt-5.3-codex", query: "明天下午 3 点的会需要我准备什么材料", sender_name: "我",
        status: "done", reply_mode: "reply", session_mode: "new", session_id: "codex-dm-demo",
        created_at: mins(320), duration_ms: 6100,
        reply_text: "林溪之前提过只需要带最新的交互原型和改动清单，不用做 PPT。",
        error: null, command_preview: "codex app-server · 新会话",
        steps: [{kind: "status", text: "已接收任务", created_at: mins(320), delivery: null}],
      },
      {
        trigger_message_id: "demo-301", chat: "7003", rule_id: "ama", trigger: "/ama", harness: "agy",
        model: "gemini-3.5-pro", query: "排查线上告警并拉取全量日志", sender_name: "我",
        status: "error", reply_mode: "reply", session_mode: "new", session_id: "agy-ops-demo",
        created_at: mins(190), duration_ms: 9200,
        reply_text: null, error: "ama_stopped",
        command_preview: "agy --input-format stream-json ...",
        steps: [
          {kind: "status", text: "已接收任务", created_at: mins(190), delivery: null},
          {kind: "commentary", text: "正在拉取近 1 小时错误日志…", created_at: mins(190), delivery: "verified"},
        ],
      },
      {
        trigger_message_id: "demo-300", chat: "7003", rule_id: "ama", trigger: "/ama", harness: "claude",
        model: "claude-sonnet", query: "把这周值班问题分类汇总", sender_name: "我",
        status: "done", reply_mode: "reply", session_mode: null, session_id: null,
        created_at: mins(520), duration_ms: 11300,
        reply_text: "本周值班共 6 起告警：4 起为第三方接口抖动自恢复，2 起为配置过期导致，均已闭环。",
        error: null, command_preview: "claude -p ...",
        steps: [{kind: "status", text: "已接收任务", created_at: mins(520), delivery: null}],
      },
    ],
    next_before: null,
  };
}

async function loadAma() {
  const isDirty = Boolean(ama.saved && ama.draft && JSON.stringify(ama.saved) !== JSON.stringify(ama.draft));
  if (ama.saved) loadAmaRuns();
  if (ama.loading || ama.saving || (ama.saved && (!live || isDirty))) return;
  ama.loading = true;
  byId("ama-load-retry").hidden = true;
  settingsFeedback("ama-load-status", ama.saved ? "" : "正在读取快捷指令…");
  try {
    const data = live ? await dashboardRequest("/api/ama/config") : {
      config: {
        enabled: true, sender_policy: "self_only", allowed_senders: [], chat_scope: "all", allowed_chats: [],
        excluded_chats: [], max_per_hour: 30, react_on_start: true, react_emoji: "OnIt", reply_on_error: true,
        max_reply_chars: 3000, rules: [
          AMA_RULE_DEFAULTS,
          {...AMA_RULE_DEFAULTS, id: "codex", name: "Codex 深度排查", trigger: "/codex", harness: "codex", enabled: true},
          {...AMA_RULE_DEFAULTS, id: "claude", name: "Claude 摘要", trigger: "/sum", harness: "claude", enabled: false, response: "brief"},
        ],
      },
      harnesses: [...AMA_MAIN_TOOL_ORDER, ...AMA_SIDE_TOOL_ORDER].map(id => ({
        id, name: amaToolTitle(id), capabilities: AMA_TOOLS[id][1], available: true,
        binary: `/usr/local/bin/${id}`, version: id === "agy" ? "0.9.4" : id === "codex" ? "0.18.0" : id === "claude" ? "1.0.32" : "0.4.2",
        notes: AMA_TOOL_META[id].summary,
      })),
      chats: [
        {id: "7001", name: "产品研发核心群", kind: "普通群", pinned: true},
        {id: "7002", name: "林溪", kind: "私聊", pinned: true},
        {id: "7003", name: "发布值班群", kind: "话题群", pinned: false},
      ],
      persona_prompt_default: AMA_DEMO_PERSONA_PROMPT,
      persona_context: AMA_DEFAULT_CONTEXT,
    };
    const firstLoad = !ama.saved;
    const stillClean = !ama.saved || JSON.stringify(ama.saved) === JSON.stringify(ama.draft);
    if (!ama.saving && stillClean) {
      applyAmaConfig(data.config, data.harnesses, data.chats, data.persona_prompt_default, data.persona_context);
    }
    byId("ama-content").hidden = false;
    byId("ama-detect").disabled = !live;
    settingsFeedback("ama-load-status", live ? "" : "当前为原型预览模式（未连接实时服务），所有页面配置均可交互体验。");
    if (firstLoad) loadAmaRuns();
  } catch (error) {
    settingsFeedback("ama-load-status", "读取失败 · " + amaError(error.message), "error");
    byId("ama-load-retry").hidden = false;
  } finally {
    ama.loading = false;
  }
}

async function refreshAmaHarnesses() {
  if (!live || ama.detecting) return;
  ama.detecting = true;
  byId("ama-detect").disabled = true;
  settingsFeedback("ama-detect-status", "正在探测本机工具…");
  try {
    ama.harnesses = (await dashboardRequest("/api/ama/harnesses?refresh=1")).harnesses.filter(item => item.id !== "gemini");
    renderAmaHarnesses();
    settingsFeedback("ama-detect-status", "已更新本机工具探测结果。", "ok");
  } catch (error) {
    settingsFeedback("ama-detect-status", "探测失败 · " + amaError(error.message), "error");
  } finally {
    ama.detecting = false;
    byId("ama-detect").disabled = false;
  }
}

function validateAmaBeforeSave() {
  const fields = [...amaRuleInputs, ...amaGlobalInputs];
  for (const el of fields) {
    if (el.disabled || el.hidden) continue;
    if (el.id === "ama-emoji-field") continue;
    if (el.dataset.amaRule === "response_emoji" && amaRule()?.response !== "react") continue;
    if (!el.checkValidity()) {
      const details = el.closest("details");
      if (details) details.open = true;
      const globalDrawer = el.closest("#ama-global-drawer");
      if (globalDrawer && !globalDrawer.classList.contains("open")) {
        window.openAmaDrawer?.("global");
      }
      el.reportValidity();
      el.focus();
      return false;
    }
  }
  return true;
}

async function saveAma(event) {
  if (event) event.preventDefault();
  if (!ama.draft || ama.saving || byId("ama-save").disabled) return;
  if (!validateAmaBeforeSave()) return;
  ama.saving = true;
  renderAmaState();
  try {
    const commandConfig = Object.fromEntries(Object.entries(ama.draft).filter(([key]) => !key.startsWith("auto_")));
    const config = live ? await dashboardRequest("/api/ama/config", commandConfig) : structuredClone(ama.draft);
    applyAmaConfig(config);
    settingsFeedback("ama-save-status", live ? "配置已保存并立即生效" : "已在预览中保存修改", "ok");
    showToast(live ? "快捷指令配置已保存" : "已在预览中保存修改");
  } catch (error) {
    settingsFeedback("ama-save-status", "保存失败 · " + amaError(error.message), "error");
  } finally {
    ama.saving = false;
    renderAmaState();
  }
}

async function testAma() {
  if (ama.testing) return;
  const ruleId = byId("ama-test-rule").value;
  if (!ruleId) {
    if (!amaRule()) return;
    const invalid = byId("ama-rule-editor").querySelector(":invalid");
    if (invalid) {
      invalid.reportValidity();
      return;
    }
  }
  const query = byId("ama-test-query").value.trim();
  if (!query) {
    settingsFeedback("ama-test-status", AMA_ERRORS.invalid_ama_query, "error");
    byId("ama-test-query").focus();
    return;
  }
  ama.testing = true;
  renderAmaState();
  settingsFeedback("ama-test-status", live ? "正在只读试跑…" : "正在生成预览试跑结果…");
  byId("ama-test-result").hidden = true;
  try {
    let result;
    if (live) {
      const choice = ruleId ? {rule_id: ruleId} : {rule: amaRule()};
      const chat = byId("ama-test-chat").value || null;
      result = await dashboardRequest("/api/ama/test", {...choice, query, chat});
    } else {
      const selected = ruleId ? ama.draft.rules.find(r => r.id === ruleId) : amaRule();
      const harness = ama.harnesses.find(h => h.id === selected.harness);
      const raw = `（原型预览回复）已按「${selected.name}」规则处理你的问题：${query}`;
      result = {
        harness: selected.harness,
        model: selected.model || "默认模型",
        response: selected.response,
        duration_ms: 420,
        raw_output: raw,
        reply: selected.response === "none" || selected.response === "react" ? null
          : (selected.reply_prefix || "") + raw + (selected.reply_suffix || ""),
        emoji: selected.response_emoji,
        command_preview: amaCommand(selected, harness),
      };
    }
    byId("ama-test-meta").textContent =
      [amaToolTitle(result.harness), result.model || "默认模型", AMA_STYLES[result.response], result.duration_ms + " ms"].join(" · ");
    byId("ama-test-reply").textContent = result.reply ?? (result.emoji ? "仅表情回应 · " + result.emoji : "不回复，仅记录历史");
    byId("ama-test-raw").textContent = result.raw_output;
    byId("ama-test-command").textContent = result.command_preview;
    byId("ama-test-result").hidden = false;
    settingsFeedback("ama-test-status", "试跑完成。", "ok");
  } catch (error) {
    settingsFeedback("ama-test-status", "试跑失败 · " + amaError(error.message), "error");
  } finally {
    ama.testing = false;
    renderAmaState();
  }
}

function amaHistoryFilter(reset = true) {
  if (reset) {
    ama.historyLimit = 30;
    ama.historyRows = [];
    ama.cursor = null;
  }
  ama.historyVersion = (ama.historyVersion || 0) + 1;
  loadAmaRuns();
}

function amaRunStateInfo(run) {
  if (run.status === "running") return {key: "running", label: "执行中"};
  if (run.status === "done") return {key: "done", label: "已完成"};
  if (run.error === "ama_stopped") return {key: "stopped", label: "已手动停止"};
  return {key: "error", label: "失败"};
}

function amaDayDividerLabel(stamp) {
  if (!stamp) return "更早";
  const date = new Date(stamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "今天";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  const md = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? md : `${date.getFullYear()}年${md}`;
}

function renderAmaRun(run, modes, open) {
  const state = amaRunStateInfo(run);
  const row = element("details", "ama-run");
  row.dataset.run = run.trigger_message_id;
  row.dataset.status = state.key;
  row.open = ama.historyAllExpanded || open.has(row.dataset.run);

  const summary = element("summary");
  const head = element("div", "ama-run-head");
  const titleText = (run.query || "无附加文字").trim().replace(/\s+/g, " ");
  const inspectBtn = element("button", "ama-trace-trigger", "查看 Prompt 与轨迹");
  inspectBtn.type = "button";
  inspectBtn.title = "弹窗查看输入 Prompt、上下文对话、Thinking、Tool Calls 与原始返回";
  inspectBtn.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    openAmaTraceModal(run);
  });
  head.append(
    element("span", "ama-run-dot"),
    element("span", "ama-run-trigger", run.trigger || "/ama"),
    element("strong", "ama-run-title", titleText),
    inspectBtn,
    element("span", "ama-state-pill " + state.key, state.label),
  );
  const metaParts = [
    new Date(run.created_at).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"}),
    amaToolTitle(run.harness),
    modes[run.session_mode],
    run.sender_name && run.sender_name !== "我" ? "触发人：" + run.sender_name : "",
    run.duration_ms == null ? "" : (run.duration_ms / 1000).toFixed(1) + " 秒",
  ].filter(Boolean);
  summary.append(head, element("div", "ama-run-meta", metaParts.join(" · ")));
  if (run.status === "running") {
    summary.append(element("div", "ama-run-preview", "当前进展：" + (run.steps.at(-1)?.text || "已排队，等待开始")));
  } else if (run.reply_text) {
    summary.append(element("div", "ama-run-preview", run.reply_text.trim().replace(/\s+/g, " ")));
  } else if (run.error) {
    summary.append(element("div", "ama-run-preview", (state.key === "stopped" ? "已停止：" : "失败原因：") + amaError(run.error)));
  }
  row.append(summary);

  const body = element("div", "ama-run-body");
  if (run.query?.length > 90) {
    const qBlock = element("div", "ama-run-block");
    qBlock.append(element("h4", "", "完整提问"), element("pre", "command-preview", run.query));
    body.append(qBlock);
  }
  if (run.steps?.length) {
    const sBlock = element("div", "ama-run-block");
    sBlock.append(element("h4", "", "过程进展"));
    const list = element("ol", "ama-timeline");
    for (const step of run.steps) {
      const item = element("li");
      const suffix = step.delivery === "verified" ? "（已发至话题）"
        : step.delivery === "unconfirmed" ? "（话题发送未确认）" : "";
      item.append(
        element("time", "num", new Date(step.created_at).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit", second: "2-digit"})),
        element("span", "", step.text + suffix),
      );
      list.append(item);
    }
    sBlock.append(list);
    body.append(sBlock);
  }
  if (run.reply_text) {
    const rBlock = element("div", "ama-run-block");
    rBlock.append(element("h4", "", "最终回复"), element("pre", "command-preview", run.reply_text));
    body.append(rBlock);
  }
  if (run.error) {
    const eBlock = element("div", "ama-run-block");
    eBlock.append(element("h4", "", state.key === "stopped" ? "停止说明" : "失败原因"),
      element("pre", "command-preview", amaError(run.error)));
    body.append(eBlock);
  }
  const actions = element("div", "ama-session");
  const traceAction = element("button", "workbench-action", "查看完整上下文 / Prompt / 轨迹");
  traceAction.type = "button";
  traceAction.onclick = () => openAmaTraceModal(run);
  actions.append(traceAction);
  if (run.session_id && !run.rule_id?.startsWith("auto:")) {
    const copy = element("button", "workbench-action", "复制续接指令");
    copy.type = "button";
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(run.trigger + " --continue=" + run.session_id + " ");
        copy.textContent = "已复制续接指令";
      } catch { copy.textContent = "复制失败"; }
    };
    actions.append(copy);
  }
  if (actions.childElementCount) body.append(actions);
  if (run.command_preview) {
    const fold = element("details", "ama-sub-fold");
    fold.append(element("summary", "", "查看执行命令"), element("pre", "command-preview", run.command_preview));
    body.append(fold);
  }
  row.append(body);
  return row;
}

function amaResolveChatAvatar(chatId, explicitAvatar = "") {
  if (explicitAvatar) return explicitAvatar;
  if (live?.models?.get(chatId)?.avatar) return live.models.get(chatId).avatar;
  const inAma = ama.chats.find(c => c.id === chatId)?.avatar;
  if (inAma) return inAma;
  if (typeof analysisHistory !== "undefined" && analysisHistory.chats?.get(chatId)?.avatar) {
    return analysisHistory.chats.get(chatId).avatar;
  }
  return "";
}

function amaFillAvatarEl(el, chatId, name, kind, explicitAvatar = "") {
  const isDm = kind === "私聊" || kind === "机器人";
  el.classList.toggle("is-dm", isDm);
  el.replaceChildren(document.createTextNode((name || "?").slice(0, 1)));
  const key = amaResolveChatAvatar(chatId, explicitAvatar);
  if (key) avatarImage(el, key);
  return el;
}

function amaRunClusterInfo(run) {
  if (run.status === "error" && !run.command_preview) {
    return {
      kind: "pre_ai",
      key: "pre:" + (run.error || "unknown"),
      badge: "未调用 AI",
      title: "前置拦截（未送达 AI）",
      detail: amaError(run.error || "前置检查未通过"),
    };
  }
  if (run.status === "done" && (run.reply_mode === "none" || run.reply_text === "AI 判断无需回复")) {
    return {
      kind: "skipped",
      key: "skip:" + (run.rule_id || ""),
      badge: "已跳过",
      title: "AI 判断无需回复 / 静默跳过",
      detail: "已由 AI 评估，未向聊天发送消息",
    };
  }
  return null;
}

function renderAmaRunCluster(clusterInfo, runs, modes, openRuns) {
  const wrap = element("details", "ama-run-cluster");
  const summary = element("summary");
  summary.insertAdjacentHTML("beforeend", '<svg class="ama-run-cluster-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>');
  const newest = new Date(runs[0].created_at).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"});
  const oldest = new Date(runs[runs.length - 1].created_at).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit"});
  const timeRange = oldest === newest ? newest : `${oldest} – ${newest}`;
  summary.append(
    element("span", "ama-state-pill " + (clusterInfo.kind === "pre_ai" ? "stopped" : "muted"), clusterInfo.badge),
    element("span", "ama-run-cluster-title", `已聚合 ${runs.length} 条 · ${clusterInfo.title}`),
    element("span", "ama-run-cluster-detail", clusterInfo.detail),
    element("time", "ama-run-cluster-time num", timeRange),
  );
  const body = element("div", "ama-run-cluster-body");
  for (const run of runs) body.append(renderAmaRun(run, modes, openRuns));
  wrap.append(summary, body);
  return wrap;
}

function renderAmaHistorySidebar() {
  const listHost = byId("ama-hist-chat-list");
  if (!listHost) return;
  const search = (byId("ama-history-search")?.value || "").trim().toLowerCase();
  const status = ama.historyStatusFilter || "";
  const sourceChats = ama.allHistoryChats.length ? ama.allHistoryChats : ama.historyChats;

  // 更新 2×2 筛选胶囊实时计数
  const sum = key => sourceChats.reduce((n, c) => n + (c[key] || 0), 0);
  const totalAll = sum("total");
  const totalRun = sum("running");
  const totalErr = sum("errors");
  const totalDone = Math.max(0, totalAll - totalRun - totalErr);
  if (byId("ama-stat-all")) byId("ama-stat-all").textContent = String(totalAll);
  if (byId("ama-stat-running")) byId("ama-stat-running").textContent = String(totalRun);
  if (byId("ama-stat-done")) byId("ama-stat-done").textContent = String(totalDone);
  if (byId("ama-stat-error")) byId("ama-stat-error").textContent = String(totalErr);

  const visible = sourceChats.filter(c => {
    if (status === "running" && !(c.running > 0)) return false;
    if (status === "error" && !(c.errors > 0)) return false;
    if (status === "done" && !((c.total || 0) > (c.running || 0) + (c.errors || 0))) return false;
    if (search) {
      const hay = `${c.name || ""} ${c.kind || ""} ${c.chat || ""}`.toLowerCase();
      if (!hay.includes(search) && !ama.historyRows.some(r => r.chat === c.chat)) return false;
    }
    return true;
  });

  if (ama.selectedHistoryChat && !visible.some(c => c.chat === ama.selectedHistoryChat)) {
    ama.selectedHistoryChat = visible[0]?.chat || null;
  } else if (!ama.selectedHistoryChat && visible.length) {
    ama.selectedHistoryChat = visible[0].chat;
  }

  if (!visible.length) {
    listHost.replaceChildren(element("p", "empty", "没有匹配的会话记录"));
    return;
  }

  listHost.replaceChildren(...visible.map(chat => {
    const kind = chat.kind || ama.chats.find(c => c.id === chat.chat)?.kind || "会话";
    const name = chat.name || ama.chats.find(c => c.id === chat.chat)?.name || "未命名会话";
    const isDm = kind === "私聊";
    const overall = chat.running > 0 ? {cls: "running", text: `${chat.running} 执行中`}
      : chat.errors > 0 ? {cls: "error", text: `${chat.errors} 异常`}
      : {cls: "done", text: "正常"};

    const btn = element("button", "ama-hist-chat-btn");
    btn.type = "button";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-current", String(chat.chat === ama.selectedHistoryChat));

    const avatarWrap = element("div", "ama-hist-avatar-wrap");
    const avatarEl = amaFillAvatarEl(element("span", "ama-history-avatar"), chat.chat, name, kind, chat.avatar);
    avatarWrap.append(avatarEl, element("span", "ama-hist-kind-dot", isDm ? "私" : "群"));

    const main = element("div", "ama-hist-chat-main");
    const top = element("div", "ama-hist-chat-top");
    top.append(
      element("span", "ama-hist-chat-name", name),
      element("time", "ama-hist-chat-time num", formatAmaTime(chat.latest)),
    );
    const meta = element("div", "ama-hist-chat-meta");
    meta.append(
      element("span", "num", `${chat.total || 0} 次执行`),
      element("span", "ama-state-pill " + overall.cls, overall.text),
    );
    main.append(top, meta);
    btn.append(avatarWrap, main);
    btn.addEventListener("click", () => {
      if (ama.selectedHistoryChat === chat.chat) return;
      ama.selectedHistoryChat = chat.chat;
      ama.historyAllExpanded = false;
      renderAmaHistorySidebar();
      amaHistoryFilter(true);
    });
    return btn;
  }));
}

function renderAmaHistory() {
  renderAmaHistorySidebar();
  const host = byId("ama-runs");
  const openRuns = new Set([...host.querySelectorAll(".ama-run[open]")].map(row => row.dataset.run));
  const modes = {resume: "自动续接", continue: "手动续接", new: "新会话"};
  const selectedId = ama.selectedHistoryChat;
  const sourceChats = ama.allHistoryChats.length ? ama.allHistoryChats : ama.historyChats;
  const activeChat = sourceChats.find(c => c.chat === selectedId);
  const runs = selectedId ? ama.historyRows.filter(r => r.chat === selectedId) : ama.historyRows;

  // 更新中岛顶栏（真实头像 + 会话统计）
  const wsTitle = byId("ama-history-title");
  const wsAvatar = byId("ama-hist-ws-avatar");
  const wsKind = byId("ama-hist-ws-kind");
  const wsTotals = byId("ama-history-totals");
  const openChatBtn = byId("ama-hist-open-chat");
  if (activeChat) {
    const name = activeChat.name || ama.chats.find(c => c.id === activeChat.chat)?.name || "未命名会话";
    const kind = activeChat.kind || ama.chats.find(c => c.id === activeChat.chat)?.kind || "会话";
    wsTitle.textContent = name;
    amaFillAvatarEl(wsAvatar, activeChat.chat, name, kind, activeChat.avatar);
    wsKind.textContent = kind;
    wsKind.hidden = false;
    wsTotals.textContent = `共 ${activeChat.total || runs.length} 次执行` +
      (activeChat.running ? ` · ${activeChat.running} 执行中` : "") +
      (activeChat.errors ? ` · ${activeChat.errors} 异常/停止` : "") +
      ` · 最近 ${formatAmaTime(activeChat.latest)}`;
    if (openChatBtn) {
      openChatBtn.hidden = false;
      openChatBtn.onclick = () => {
        if (typeof selectChat === "function") selectChat(activeChat.chat);
        setView("chat");
      };
    }
  } else {
    wsTitle.textContent = "全部执行记录";
    wsAvatar.replaceChildren(document.createTextNode("全"));
    wsAvatar.classList.remove("is-dm");
    wsKind.hidden = true;
    if (openChatBtn) openChatBtn.hidden = true;
  }

  const expandBtn = byId("ama-hist-expand-all");
  if (expandBtn) expandBtn.textContent = ama.historyAllExpanded ? "收起全部" : "展开全部";

  // 按日期聚合 + 连续同类未触发 AI 拦截 / AI 判断跳过自动折叠聚合
  const byDay = new Map();
  for (const run of runs) {
    const day = amaDayDividerLabel(run.created_at);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(run);
  }
  host.replaceChildren(...[...byDay].map(([dayLabel, dayRuns]) => {
    const section = element("div", "ama-day-group");
    const divider = element("div", "analysis-day-divider", `${dayLabel} · ${dayRuns.length} 条`);
    section.append(divider);

    let i = 0;
    while (i < dayRuns.length) {
      const info = amaRunClusterInfo(dayRuns[i]);
      if (!info) {
        section.append(renderAmaRun(dayRuns[i], modes, openRuns));
        i++;
        continue;
      }
      let j = i + 1;
      while (j < dayRuns.length) {
        const nextInfo = amaRunClusterInfo(dayRuns[j]);
        if (!nextInfo || nextInfo.key !== info.key) break;
        j++;
      }
      const slice = dayRuns.slice(i, j);
      if (slice.length >= 2 || info.kind === "pre_ai") {
        section.append(renderAmaRunCluster(info, slice, modes, openRuns));
      } else {
        section.append(renderAmaRun(slice[0], modes, openRuns));
      }
      i = j;
    }
    return section;
  }));

  byId("ama-more").hidden = !ama.cursor;
  settingsFeedback("ama-run-status", runs.length ? "" : "当前会话暂无符合条件的执行记录。");
}

async function loadAmaRuns(more = false) {
  if (view !== "ama" && view !== "history") return;
  if (ama.loadingRuns) {
    ama.reloadRuns = true;
    return;
  }
  ama.loadingRuns = true;
  byId("ama-more").disabled = true;
  const version = ama.historyVersion;
  const chatFilter = ama.selectedHistoryChat || "";
  const statusFilter = ama.historyStatusFilter || "";
  const searchFilter = byId("ama-history-search").value.trim();
  const query = new URLSearchParams({status: statusFilter, chat: chatFilter, q: searchFilter});
  try {
    let data;
    let rows = [];
    let before = more === true ? ama.cursor : null;
    if (live) {
      // 首次加载或还没有全量会话列表时，先拉一次全局聚合列表
      if (!ama.allHistoryChats.length && chatFilter) {
        const overview = await dashboardRequest("/api/ama/history");
        if (version !== ama.historyVersion) return;
        ama.allHistoryChats = overview.chats || [];
      }
      rows = before ? ama.historyRows.slice() : [];
      do {
        if (before) query.set("before", before);
        data = await dashboardRequest("/api/ama/history?" + query);
        if (version !== ama.historyVersion) return;
        rows.push(...data.runs);
        before = data.next_before;
      } while (before && rows.length < (ama.historyLimit || 30));
    } else {
      data = amaDemoHistory();
      rows = data.runs.filter(run => {
        if (chatFilter && run.chat !== chatFilter) return false;
        if (statusFilter && run.status !== statusFilter) return false;
        if (searchFilter) {
          const hay = [run.trigger, run.query, run.reply_text || ""].join(" ").toLowerCase();
          if (!hay.includes(searchFilter.toLowerCase())) return false;
        }
        return true;
      });
      before = null;
    }
    ama.historyChats = data.chats || [];
    if (!chatFilter && !statusFilter && !searchFilter) {
      ama.allHistoryChats = data.chats || [];
    } else if (!ama.allHistoryChats.length && data.chats?.length) {
      ama.allHistoryChats = data.chats;
    }
    // 首次进入自动选中最近活跃的第一个会话并按该会话加载完整明细
    if (!ama.selectedHistoryChat && ama.allHistoryChats.length) {
      ama.selectedHistoryChat = ama.allHistoryChats[0].chat;
      if (live && !rows.some(r => r.chat === ama.selectedHistoryChat)) {
        const sub = await dashboardRequest("/api/ama/history?" + new URLSearchParams({chat: ama.selectedHistoryChat, status: statusFilter, q: searchFilter}));
        if (version === ama.historyVersion) {
          rows = sub.runs || [];
          before = sub.next_before;
        }
      }
    }
    ama.historyRows = rows;
    ama.historyLimit = rows.length || 30;
    ama.cursor = before;
    const groups = ama.allHistoryChats.length ? ama.allHistoryChats : ama.historyChats;
    const total = key => groups.reduce((n, item) => n + (item[key] || 0), 0);
    const totalRuns = total("total");
    const badge = byId("ama-history-badge");
    badge.hidden = !groups.length;
    badge.textContent = `${groups.length} 会话 · ${totalRuns}`;
    renderAmaHistory();
  } catch (error) {
    settingsFeedback("ama-run-status", "执行记录读取失败 · " + amaError(error.message), "error");
  } finally {
    ama.loadingRuns = false;
    byId("ama-more").disabled = false;
    if (ama.reloadRuns) {
      ama.reloadRuns = false;
      loadAmaRuns();
    }
  }
}

const auto = {draft:null, saved:null, current:null, chats:[], harnesses:[], busy:false,
  contacts:new Map(), searchVersion:0, searchTimer:null};
const autoInput = key => document.querySelector('[data-auto="' + key + '"]');
const autoRule = () => auto.draft?.auto_rules.find(r => r.id === auto.current);
const autoPrivate = r => r.scene === "private";
const autoOptions = r => autoPrivate(r) ?
  {include:"指定人", exclude:"过滤 · 排除指定人", all:"所有人"} :
  {include:"指定群", exclude:"排除指定群", all:"所有群"};
const autoConfig = ({auto_rules = [], auto_enabled = false, auto_max_per_hour = 30}) =>
  ({auto_rules, auto_enabled, auto_max_per_hour});

function autoChanged() {
  const dirty = JSON.stringify(auto.draft) !== JSON.stringify(auto.saved);
  const saveBar = byId("auto-save-bar");
  const dirtyDot = byId("auto-dirty-dot");
  const discard = byId("auto-discard");
  byId("auto-dirty").hidden = !dirty;
  if (dirtyDot) dirtyDot.hidden = !dirty;
  if (discard) discard.hidden = !dirty || auto.busy;
  byId("auto-save").disabled = !dirty || auto.busy;
  const active = auto.draft.auto_rules.filter(r => r.enabled).length;
  const pill = byId("auto-rule-count-pill");
  if (pill) pill.textContent = `${active} / ${auto.draft.auto_rules.length}`;
  byId("auto-summary").textContent = (auto.draft.auto_enabled ? "总开关已开启" : "总开关已暂停") +
    " · 群聊仅响应直接 @ 你，忽略 @ 所有人";
  const statusText = byId("auto-status")?.textContent?.trim();
  if (saveBar) saveBar.hidden = !dirty && !auto.busy && !statusText;
}

function renderAutoList() {
  byId("auto-list").replaceChildren(...auto.draft.auto_rules.map(r => {
    const b = element("button", "ama-rule" + (r.enabled ? "" : " is-disabled"));
    b.type = "button";
    b.setAttribute("aria-pressed", String(r.id === auto.current));
    const top = element("div", "ama-rule-top");
    const ident = element("span", "ama-rule-ident");
    ident.append(
      element("span", "ama-rule-trigger", autoPrivate(r) ? "私聊" : "@我"),
      element("span", "ama-rule-name", r.name || "待命名"),
    );
    const dot = element("span", "ama-rule-dot" + (r.enabled ? " on" : ""));
    top.append(ident, dot);
    const meta = element("span", "ama-rule-meta", [
      autoOptions(r)[r.scope],
      r.mode === "fixed" ? "固定回复" : r.mode === "always" ? "每次 AI" : "AI 判断",
      r.enabled ? "" : "已停用",
    ].filter(Boolean).join(" · "));
    b.append(top, meta);
    b.onclick = () => { auto.current = r.id; renderAutoEditor(); };
    return b;
  }));
}

function renderAutoTargets() {
  clearTimeout(auto.searchTimer);
  const version = ++auto.searchVersion;
  const r = autoRule();
  if (!r) return;
  const dm = autoPrivate(r);
  const input = byId("auto-search");
  input.placeholder = dm ? "搜索本地通讯录 · 姓名、备注、拼音或用户 ID" : "搜索群名或会话 ID";
  const q = input.value.trim().toLowerCase();
  const status = byId("auto-search-status");
  status.hidden = true;
  const known = auto.chats.filter(c => dm ? c.kind === "私聊" : ["普通群","话题群"].includes(c.kind));
  const recent = known.filter(c => [c.name,c.id,c.peer_id].some(x => x?.toLowerCase().includes(q)));
  const missing = dm && !q ? r.senders.filter(id => !auto.contacts.has(id) && !known.some(c => c.peer_id === id)) : [];
  const lookup = live && dm && r.scope !== "all" && (q || missing.length);
  function show(hits, notice = "") {
    const rows = new Map();
    const key = c => c.peer_id || "chat:" + c.id;
    if (dm) {
      for (const c of hits) {
        auto.contacts.set(c.peer_id, c);
        rows.set(key(c), c);
      }
      if (!q) {
        for (const id of r.senders) {
          const c = auto.contacts.get(id);
          if (c) rows.set(key(c), c);
        }
      }
    }
    for (const c of recent) rows.set(key(c), c);
    renderAutoChoices(r, [...rows.values()]);
    status.textContent = notice || (!rows.size ? (dm ? "未在本地通讯录中找到，可直接填写用户 ID。" : "没有匹配的会话，可直接填写会话 ID。") : "");
    status.hidden = !status.textContent;
  }
  show([], lookup ? "正在查询本地通讯录…" : "");
  if (!lookup) return;
  auto.searchTimer = setTimeout(async () => {
    const current = () => version === auto.searchVersion && autoRule() === r;
    try {
      if (q) {
        const result = await dashboardRequest("/api/ama/contacts?q=" + encodeURIComponent(q));
        if (current()) show(result.contacts, result.more ? "显示前 50 个匹配项，请补充姓名或 ID 缩小范围。" : "");
      } else {
        for (let i = 0; i < missing.length && current(); i += 50) {
          const result = await dashboardRequest("/api/ama/contacts?ids=" + encodeURIComponent(missing.slice(i, i+50).join(",")));
          if (!current()) return;
          for (const c of result.contacts) auto.contacts.set(c.peer_id, c);
        }
        if (current()) show([]);
      }
    } catch {
      if (current()) show([], "通讯录查询失败，当前仅显示已加载的联系人。");
    }
  }, 180);
}

function renderAutoChoices(r, rows) {
  const dm = autoPrivate(r);
  byId("auto-count").textContent = "已选 " + (r.senders.length + r.chats.length) + (dm ? " 人" : " 个群");
  const checked = c => r.chats.includes(c.id) || (dm && r.senders.includes(c.peer_id));
  rows.sort((a,b) => Number(checked(b)) - Number(checked(a)));
  byId("auto-choices").replaceChildren(...rows.map(c => {
    const label = element("label","ama-chat-check");
    const box = element("input");
    box.type = "checkbox";
    box.checked = checked(c);
    box.onchange = () => {
      r.chats = r.chats.filter(id => id !== c.id);
      if (dm && c.peer_id) r.senders = r.senders.filter(id => id !== c.peer_id);
      if (box.checked) {
        if (dm && c.peer_id) r.senders.push(c.peer_id);
        else r.chats.push(c.id);
      }
      byId("auto-ids").value = (dm ? r.senders : r.chats).join(", ");
      byId("auto-count").textContent = "已选 " + (r.senders.length + r.chats.length) + (dm ? " 人" : " 个群");
      autoChanged();
    };
    label.append(box, element("span","",c.name), element("small","num",dm && !c.peer_id ? "会话 " + c.id : c.peer_id || c.id));
    return label;
  }));
}

function autoVisibility() {
  const r = autoRule();
  if (!r) return;
  const ai = r.mode !== "fixed", react = r.response === "react";
  byId("auto-ai").hidden = !ai;
  byId("auto-fixed").hidden = ai || react;
  byId("auto-location").hidden = react;
  byId("auto-emoji").hidden = !react;
  byId("auto-suffix").hidden = react;
  byId("auto-targets").hidden = r.scope === "all";
  byId("auto-target-title").textContent = (r.scope === "exclude" ? "不回复以下" : "只回复以下") + (autoPrivate(r) ? "联系人" : "群");
  autoInput("effort").disabled = !auto.harnesses.find(h => h.id === r.harness)?.capabilities.includes("effort");
}

function renderAutoEditor() {
  const r = autoRule();
  renderAutoList();
  autoChanged();
  byId("auto-empty").hidden = Boolean(r);
  byId("auto-editor").hidden = byId("auto-editor").disabled = !r;
  byId("auto-test-result").hidden = true;
  settingsFeedback("auto-test-status","");
  if (!r) return;
  byId("auto-scope-title").textContent = autoPrivate(r) ? "私聊范围" : "群聊 @我 的范围";
  byId("auto-id-title").textContent = autoPrivate(r) ? "用户 ID" : "群会话 ID";
  if (byId("auto-editor-scene")) byId("auto-editor-scene").textContent = autoPrivate(r) ? "私聊" : "群聊 @我";
  if (byId("auto-editor-name")) byId("auto-editor-name").textContent = r.name || "未命名规则";
  if (byId("auto-editor-scope-chip")) byId("auto-editor-scope-chip").textContent = autoOptions(r)[r.scope] || r.scope;
  if (byId("auto-summary-engine")) {
    byId("auto-summary-engine").textContent = `${amaToolTitle(r.harness)} · ${r.model || "默认模型"} · 上下文 ${r.context_messages ?? 6} 条`;
  }
  autoInput("scope").replaceChildren(...Object.entries(autoOptions(r)).map(([k,v]) => new Option(v,k)));
  autoInput("harness").replaceChildren(...auto.harnesses.map(h => new Option(h.name + (h.available ? "" : " · 未安装"), h.id)));
  for (const input of document.querySelectorAll("[data-auto]")) setAmaInput(input, r[input.dataset.auto]);
  byId("auto-search").value = "";
  byId("auto-ids").value = (autoPrivate(r) ? r.senders : r.chats).join(", ");
  autoVisibility();
  renderAutoTargets();
  window.syncGlassSelects?.();
}

function applyAuto(config) {
  auto.saved = autoConfig(config);
  auto.draft = structuredClone(auto.saved);
  if (!autoRule()) auto.current = auto.draft.auto_rules[0]?.id;
  byId("auto-enabled").checked = auto.draft.auto_enabled;
  byId("auto-limit").value = auto.draft.auto_max_per_hour;
  byId("auto-form").hidden = false;
  renderAutoEditor();
}

async function loadAuto() {
  if (auto.busy || (auto.draft && !byId("auto-dirty").hidden)) return;
  auto.busy = true;
  byId("auto-fields").disabled = true;
  settingsFeedback("auto-load-status","正在读取自动回复…");
  try {
    const data = live ? await dashboardRequest("/api/ama/config") :
      {config: auto.saved || {}, chats:[], harnesses:Object.entries(AMA_TOOLS).map(([id,[name,capabilities]]) => ({id,name,capabilities}))};
    auto.chats = data.chats;
    auto.contacts.clear();
    auto.harnesses = data.harnesses;
    applyAuto(data.config);
    settingsFeedback("auto-load-status","");
  } catch(error) {
    settingsFeedback("auto-load-status","读取失败 · " + amaError(error.message),"error");
  } finally {
    auto.busy = false;
    byId("auto-fields").disabled = false;
    if (auto.draft) autoChanged();
  }
}

function bindAuto() {
  function create(scene, source) {
    const r = source ? structuredClone(source) : {
      name: scene === "private" ? "私聊回复" : "群聊 @我", scene, scope:"include", chats:[], senders:[],
      mode:"smart", fixed_text:"", harness:"codex", model:"", effort:"", context_messages:6, cooldown:60, reply_delay:300,
      response:"full", response_emoji:"OK", reply_mode:"reply", reply_suffix:AMA_RULE_DEFAULTS.reply_suffix,
      system_prompt:"只回复明确向我提出、且能根据已有信息准确回答的问题。通知、寒暄、无需回答或拿不准的消息请跳过。",
    };
    r.id = crypto.randomUUID();
    r.enabled = false;
    if (source) r.name = r.name.slice(0,95) + " 副本";
    auto.current = r.id;
    auto.draft.auto_rules.push(r);
    renderAutoEditor();
    autoInput("name").select();
  }
  byId("auto-mention").onclick = () => create("mention");
  byId("auto-private").onclick = () => create("private");
  if (byId("auto-empty-mention")) byId("auto-empty-mention").onclick = () => create("mention");
  if (byId("auto-empty-private")) byId("auto-empty-private").onclick = () => create("private");
  if (byId("auto-discard")) byId("auto-discard").onclick = () => {
    if (!auto.saved || auto.busy) return;
    applyAuto(structuredClone(auto.saved));
    settingsFeedback("auto-status", "");
    showToast("已恢复到上次保存的自动回复配置");
  };
  byId("auto-copy").onclick = () => create(null,autoRule());
  byId("auto-delete").onclick = () => {
    auto.draft.auto_rules = auto.draft.auto_rules.filter(r => r.id !== auto.current);
    auto.current = auto.draft.auto_rules[0]?.id;
    renderAutoEditor();
  };
  byId("auto-history").onclick = () => setView("history");
  const handleAutoInput = event => {
    const input = event.target, r = autoRule();
    if (input.id === "auto-enabled") auto.draft.auto_enabled = input.checked;
    if (input.id === "auto-limit") auto.draft.auto_max_per_hour = input.valueAsNumber;
    if (input.id === "auto-search") renderAutoTargets();
    if (input.id === "auto-ids" && r) {
      r[autoPrivate(r) ? "senders" : "chats"] = amaChatIds(input.value);
      renderAutoTargets();
    }
    if (input.dataset.auto && r) {
      r[input.dataset.auto] = amaInputValue(input);
      if (input.dataset.auto === "scope") renderAutoTargets();
      if (byId("auto-editor-name")) byId("auto-editor-name").textContent = r.name || "未命名规则";
      if (byId("auto-editor-scope-chip")) byId("auto-editor-scope-chip").textContent = autoOptions(r)[r.scope] || r.scope;
      if (byId("auto-summary-engine")) {
        byId("auto-summary-engine").textContent = `${amaToolTitle(r.harness)} · ${r.model || "默认模型"} · 上下文 ${r.context_messages ?? 6} 条`;
      }
      autoVisibility();
      renderAutoList();
    }
    byId("auto-test-result").hidden = true;
    settingsFeedback("auto-status","");
    autoChanged();
    window.syncGlassSelects?.();
  };
  byId("auto-form").oninput = handleAutoInput;
  byId("auto-form").onchange = handleAutoInput;
  byId("auto-form").onsubmit = async event => {
    event.preventDefault();
    if (auto.busy || byId("auto-save").disabled) return;
    auto.busy = true;
    byId("auto-fields").disabled = true;
    byId("auto-save").disabled = true;
    try {
      applyAuto(live ? await dashboardRequest("/api/ama/config",auto.draft) : auto.draft);
      settingsFeedback("auto-status","已保存。","ok");
    } catch(error) {
      settingsFeedback("auto-status",amaError(error.message),"error");
    } finally {
      auto.busy = false;
      byId("auto-fields").disabled = false;
      autoChanged();
    }
  };
  byId("auto-test").onclick = async () => {
    const query = byId("auto-test-query").value.trim();
    if (!query || !live) return settingsFeedback("auto-test-status","请连接看板并填写模拟来信。","error");
    byId("auto-test").disabled = true;
    byId("auto-test-result").hidden = true;
    settingsFeedback("auto-test-status","正在试跑…");
    const selected = JSON.stringify(autoRule());
    try {
      const result = await dashboardRequest("/api/ama/test",{auto_rule:autoRule(),query});
      if (JSON.stringify(autoRule()) !== selected || byId("auto-test-query").value.trim() !== query)
        return settingsFeedback("auto-test-status","规则或来信已变化，请重新试跑。");
      byId("auto-test-result").textContent = result.reply ?? (result.emoji ? "仅表情回应 · "+result.emoji : result.raw_output);
      byId("auto-test-result").hidden = false;
      settingsFeedback("auto-test-status","试跑完成，未发送。","ok");
    } catch(error) { settingsFeedback("auto-test-status",amaError(error.message),"error"); }
    finally { byId("auto-test").disabled = false; }
  };
}

function bindAma() {
  const changeChats = value => { if (ama.draft) ama.draft[amaChatsField()] = value; };
  const changeRuleChats = value => { if (amaRule()) amaRule().chats = value; };

  function handleAmaInput(event) {
    const input = event.target;
    if (!input) return;
    if (input.dataset.amaGlobal) {
      const field = input.dataset.amaGlobal;
      const value = amaInputValue(input);
      ama.draft[field] = field === "allowed_senders" ? value.split(/[\n,，、]+/u).map(item => item.trim()).filter(Boolean) : value;
      // 保持同字段多控件同步（如左岛总开关）
      for (const peer of amaGlobalInputs) {
        if (peer !== input && peer.dataset.amaGlobal === field) setAmaInput(peer, value);
      }
      if (["chat_scope", "sender_policy"].includes(field)) {
        renderAmaPermissions();
        renderAmaCommand();
      }
    } else if (input.dataset.amaRule) {
      const field = input.dataset.amaRule;
      let value = amaInputValue(input);
      if (field === "persona_prompt") {
        const defaultText = (ama.personaPromptDefault || AMA_DEMO_PERSONA_PROMPT).trim();
        if (value.trim() === defaultText) value = "";
      }
      amaRule()[field] = value;
      if (["trigger", "name", "enabled", "harness", "response", "sandbox"].includes(field)) {
        renderAmaRuleList();
        if (field === "harness") renderAmaHarnesses();
      }
      renderAmaCommand();
    } else {
      return;
    }
    renderAmaState(true);
  }

  byId("ama-more").onclick = () => loadAmaRuns(true);
  byId("ama-hist-status-chips")?.addEventListener("click", e => {
    const chip = e.target.closest("button[data-hist-status]");
    if (!chip) return;
    ama.historyStatusFilter = chip.dataset.histStatus || "";
    for (const btn of byId("ama-hist-status-chips").querySelectorAll("button[data-hist-status]")) {
      btn.setAttribute("aria-pressed", String(btn === chip));
    }
    amaHistoryFilter(true);
  });
  byId("ama-hist-expand-all")?.addEventListener("click", () => {
    ama.historyAllExpanded = !ama.historyAllExpanded;
    for (const row of byId("ama-runs").querySelectorAll(".ama-run")) row.open = ama.historyAllExpanded;
    byId("ama-hist-expand-all").textContent = ama.historyAllExpanded ? "收起全部" : "展开全部";
  });
  byId("ama-toggle-engines-rail")?.addEventListener("click", () => {
    const hub = byId("ama-history-hub");
    if (!hub) return;
    const collapsed = hub.classList.toggle("engines-collapsed");
    byId("ama-toggle-engines-rail").setAttribute("aria-pressed", String(!collapsed));
  });
  let searchTimer;
  byId("ama-history-search").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      renderAmaHistorySidebar();
      amaHistoryFilter(true);
    }, 220);
  };
  byId("ama-form").addEventListener("input", handleAmaInput);
  byId("ama-form").addEventListener("change", handleAmaInput);
  byId("ama-global-drawer").addEventListener("input", handleAmaInput);
  byId("ama-global-drawer").addEventListener("change", handleAmaInput);

  // 安全权限分段胶囊点击绑定
  byId("ama-sandbox-pills").addEventListener("click", e => {
    const btn = e.target.closest("button[data-sandbox-val]");
    const rule = amaRule();
    if (!btn || btn.disabled || !rule || ama.saving) return;
    rule.sandbox = btn.dataset.sandboxVal;
    const sel = byId("ama-rule-editor").querySelector('[data-ama-rule="sandbox"]');
    if (sel) sel.value = rule.sandbox;
    renderAmaRuleList();
    renderAmaCommand();
    renderAmaState(true);
  });

  // 单步 / 多步编排切换
  byId("ama-toggle-steps").addEventListener("click", () => {
    ama.expandSteps = !ama.expandSteps;
    renderAmaCommand();
  });

  // 放弃未保存修改
  const discardChanges = () => {
    if (!ama.saved || ama.saving) return;
    applyAmaConfig(structuredClone(ama.saved));
    settingsFeedback("ama-save-status", "");
    showToast("已恢复到上次保存的配置");
  };
  byId("ama-discard").addEventListener("click", discardChanges);
  byId("ama-global-discard").addEventListener("click", discardChanges);
  byId("ama-global-save").addEventListener("click", () => saveAma());

  // 右岛「更多 ⋯」菜单与快捷跳转
  const amaMoreBtn = byId("ama-ws-more-btn");
  const amaMoreMenu = byId("ama-ws-more-menu");
  if (amaMoreBtn && amaMoreMenu) {
    amaMoreBtn.addEventListener("click", e => {
      e.stopPropagation();
      const willOpen = amaMoreMenu.hidden;
      amaMoreMenu.hidden = !willOpen;
      amaMoreBtn.setAttribute("aria-expanded", String(willOpen));
    });
    amaMoreMenu.addEventListener("click", () => {
      amaMoreMenu.hidden = true;
      amaMoreBtn.setAttribute("aria-expanded", "false");
    });
    document.addEventListener("click", e => {
      if (!e.target.closest("#ama-ws-more-wrap")) {
        amaMoreMenu.hidden = true;
        amaMoreBtn.setAttribute("aria-expanded", "false");
      }
    });
  }
  byId("ama-jump-command").addEventListener("click", () => {
    const promptFold = byId("ama-fold-prompt");
    const cmdFold = byId("ama-command-fold");
    if (promptFold) promptFold.open = true;
    if (cmdFold) {
      cmdFold.open = true;
      cmdFold.scrollIntoView({behavior: "smooth", block: "nearest"});
    }
  });

  byId("ama-persona-prompt-reset").addEventListener("click", () => {
    const rule = amaRule();
    if (!rule) return;
    rule.persona_prompt = "";
    const textarea = byId("ama-rule-editor").querySelector('[data-ama-rule="persona_prompt"]');
    if (textarea) textarea.value = ama.personaPromptDefault || AMA_DEMO_PERSONA_PROMPT;
    renderAmaPersonaPromptBadge();
    renderAmaDisclosureSummaries(rule);
    renderAmaState(true);
  });
  byId("ama-global-chat-ids").addEventListener("input", () => updateAmaChatIds("ama-global-chat-ids", "ama-global-chat-checks", changeChats));
  byId("ama-rule-chat-ids").addEventListener("input", () => updateAmaChatIds("ama-rule-chat-ids", "ama-rule-chat-checks", changeRuleChats));
  byId("ama-template").onchange = event => {
    if (!event.target.value) return;
    amaRule().steps = structuredClone(AMA_TEMPLATES[event.target.value]);
    ama.expandSteps = event.target.value !== "agent";
    event.target.value = "";
    refreshAmaSteps();
    renderAmaRuleList();
  };
  for (const [key, title] of Object.entries(AMA_STEP_NAMES)) byId("ama-add-kind").add(new Option(title, key));
  byId("ama-add-step").onclick = () => {
    const type = byId("ama-add-kind").value;
    const step = {type};
    if (type === "decide") step.routes = "run skip";
    amaRule().steps.push(step);
    ama.expandSteps = true;
    refreshAmaSteps();
    renderAmaRuleList();
    byId("ama-step-list").lastElementChild.querySelector("textarea")?.focus();
  };
  function addRule(source) {
    let n = 2;
    const base = source.trigger.slice(0, 74) || "/ama";
    while (ama.draft.rules.some(rule => rule.trigger === base + n)) n++;
    const rule = {...structuredClone(source), id: crypto.randomUUID(), trigger: base + n, enabled: false};
    ama.draft.rules.push(rule);
    ama.current = rule.id;
    ama.expandSteps = false;
    renderAmaEditor();
    renderAmaHarnesses();
    renderAmaState(true);
    amaRuleInputs.find(input => input.dataset.amaRule === "trigger").focus();
  }
  byId("ama-rule-add").onclick = () => addRule(AMA_RULE_DEFAULTS);
  byId("ama-rule-copy").onclick = () => addRule(amaRule());
  byId("ama-rule-delete").addEventListener("click", () => {
    const index = ama.draft.rules.findIndex(rule => rule.id === ama.current);
    ama.draft.rules.splice(index, 1);
    ama.current = (ama.draft.rules[index] || ama.draft.rules.at(-1))?.id;
    ama.expandSteps = false;
    renderAmaEditor();
    renderAmaHarnesses();
    renderAmaState(true);
  });
  byId("ama-form").addEventListener("submit", saveAma);
  byId("ama-load-retry").addEventListener("click", loadAma);
  byId("ama-detect").addEventListener("click", refreshAmaHarnesses);
  byId("ama-test-rule").addEventListener("change", () => renderAmaState());
  byId("ama-test").addEventListener("click", testAma);
}

function settingsDurationFactor() {
  return setting("duration-unit").value === "minutes" ? 60 : 1;
}

function renderSettingsDuration() {
  const factor = settingsDurationFactor();
  const duration = setting("debounce_seconds");
  duration.max = 86400 / factor;
  duration.value = Number.isFinite(settings.duration) ? settings.duration / factor : "";
}

function quietMinutes(seconds) {
  return `${(seconds / 60).toLocaleString("zh-CN", {maximumFractionDigits: 1})} 分钟`;
}

function renderDecayPreview() {
  const stepInput = setting("decay_step_messages");
  const floorInput = setting("min_debounce_seconds");
  const capInput = setting("max_batch_messages");
  const maxWaitInput = setting("max_wait_seconds");
  const base = settings.duration;
  const step = stepInput.valueAsNumber;
  const floor = floorInput.valueAsNumber;
  const cap = capInput.valueAsNumber;
  const maxWait = maxWaitInput.valueAsNumber;
  capInput.setCustomValidity(cap > 0 && cap < 10 ? AGENT_ERRORS.invalid_agent_max_batch_messages : "");
  const preview = byId("settings-decay-preview");
  if (!settings.saved || ![stepInput, floorInput, capInput, maxWaitInput, setting("debounce_seconds")].every(input => input.validity.valid)) {
    preview.textContent = "";
    return;
  }
  const waitText = maxWait ? `从首条消息起最多等 ${quietMinutes(maxWait)}` : "单批无最长等待限制";
  const capText = cap ? `满 ${cap} 条直接切批` : "单批条数无上限";
  let text = `静默 ${quietMinutes(base)}后切批，${waitText}，${capText}。`;
  if (step && base > floor) {
    const steps = [0, 1, 2, 3].filter(level => !cap || level * step < cap).map(level => {
      const count = level ? level * step : step === 1 ? 0 : `0–${Math.min(step, cap || step) - 1}`;
      return `${count} 条 ${quietMinutes(Math.max(floor, base * 0.75 ** level))}`;
    });
    text += `静默时长随条数缩短：${steps.join(" → ")}（下限 ${quietMinutes(floor)}）。`;
  }
  preview.textContent = text;
}

function renderSettingsModels() {
  const name = setting("provider").value;
  if (settings.saved.providers[name]?.type !== "anthropic") return;
  const catalog = settings.catalogs.get(name);
  const models = catalog?.models || [];
  const choice = byId("settings-model-choice");
  const current = setting("model").value.trim();
  const known = models.some(model => model.id === current) && !settings.custom.has(name);
  const options = models.map(model => new Option(model.name === model.id ? model.id : `${model.name} (${model.id})`, model.id));
  choice.replaceChildren(...options, new Option("手动输入模型 ID", ""));
  choice.value = known ? current : "";
  choice.disabled = !models.length;
  byId("settings-model-manual").hidden = known;
  byId("settings-refresh-models").disabled = Boolean(catalog?.loading);
  const status = byId("settings-model-status");
  status.textContent = catalog?.loading ? "正在读取模型列表…"
    : catalog && !models.length ? "模型列表暂不可用，可以手动输入模型 ID。" : "";
  status.hidden = !status.textContent;
}

function renderSettingsProvider() {
  const name = setting("provider").value;
  const provider = settings.saved.providers[name] || {};
  const draft = {...provider, ...settings.drafts.get(name)};
  const gateway = provider.type === "anthropic";
  for (const field of PROVIDER_FIELDS) setting(field).value = draft[field] ?? "";
  validateSettingTimeout();
  for (const id of ["settings-catalog", "settings-base-url", "settings-effort"]) byId(id).hidden = !gateway;
  setting("base_url").disabled = setting("effort").disabled = !gateway;
  byId("settings-command").hidden = gateway;
  byId("settings-command-preview").textContent = provider.command || "未配置命令";
  byId("settings-model-manual").hidden = false;
  byId("settings-model-label").textContent = gateway ? "模型 ID" : "模型名称（可选）";
  renderSettingsModels();
}

function validateSettingTimeout() {
  const timeout = setting("timeout");
  timeout.setCustomValidity(timeout.valueAsNumber === 0 ? AGENT_ERRORS.invalid_agent_timeout : "");
}

function rememberSettingsProvider() {
  const name = setting("provider").value;
  const provider = settings.saved.providers[name];
  if (!provider) return;
  validateSettingTimeout();
  const values = {model: setting("model").value.trim(), timeout: setting("timeout").valueAsNumber};
  if (provider.type === "anthropic") Object.assign(values, {base_url: setting("base_url").value.trim(), effort: setting("effort").value});
  const changes = Object.fromEntries(Object.entries(values).filter(([field, value]) => value !== (provider[field] ?? "")));
  if (Object.keys(changes).length) settings.drafts.set(name, changes);
  else settings.drafts.delete(name);
}

async function loadSettingsModels(refresh = false) {
  const name = setting("provider").value;
  if (!settings.saved || settings.saved.providers[name]?.type !== "anthropic") return;
  const prior = settings.catalogs.get(name);
  if (prior?.loading || (prior && !refresh)) return;
  const catalog = {loading: true, models: prior?.models || []};
  settings.catalogs.set(name, catalog);
  renderSettingsModels();
  try {
    const query = new URLSearchParams({provider: name, refresh: refresh ? "1" : "0"});
    catalog.models = live ? (await dashboardRequest("/api/agent/models?" + query)).models : [
      {id: DEMO_SETTINGS.providers.magpie.model, name: "Claude Sonnet 4.5"},
      {id: "deepseek/deepseek-flash", name: "DeepSeek Flash"},
    ];
  } catch {
    catalog.models = [];
  } finally {
    catalog.loading = false;
    if (setting("provider").value === name && settings.catalogs.get(name) === catalog) renderSettingsModels();
  }
}

function applySettings(config) {
  for (const [name, provider] of Object.entries(config.providers)) {
    if (provider.base_url !== settings.saved?.providers[name]?.base_url) settings.catalogs.delete(name);
  }
  settings.saved = config;
  settings.resetPrompt = false;
  settings.drafts.clear();
  settings.custom.clear();
  for (const field of SETTINGS_TOGGLES) setting(field).checked = config[field];
  for (const field of SETTINGS_NUMBERS) setting(field).value = config[field];
  setting("provider").replaceChildren(...Object.keys(config.providers).map(name => new Option(name, name)));
  if (!Object.hasOwn(config.providers, config.provider)) {
    const invalid = new Option(`${config.provider}（不可用）`, config.provider);
    invalid.disabled = true;
    setting("provider").prepend(invalid);
  }
  setting("provider").value = config.provider;
  setting("prompt").value = config.prompt;
  settings.duration = config.debounce_seconds;
  setting("duration-unit").value = settings.duration % 60 === 0 ? "minutes" : "seconds";
  renderSettingsDuration();
  renderSettingsProvider();
  loadSettingsModels();
}

async function loadSettings() {
  if (settings.loading || settings.saving || (settings.saved && (!live || Object.keys(settingsPatch()).length))) return;
  byId("settings-demo").hidden = Boolean(live);
  byId("settings-load-error").hidden = true;
  settings.loading = true;
  updateSettingsState();
  try {
    applySettings(live ? await dashboardRequest("/api/agent/config") : DEMO_SETTINGS);
  } catch (error) {
    byId("settings-load-status").textContent = "设置读取失败 · " + agentErrorMessage(error.message);
    byId("settings-load-error").hidden = false;
  } finally {
    settings.loading = false;
    updateSettingsState();
  }
}

function applyDemoSettings(changes) {
  const {providers = {}, prompt, ...fields} = changes;
  const saved = settings.saved;
  const config = {...saved, ...fields, providers: {...saved.providers}};
  for (const [name, edits] of Object.entries(providers)) config.providers[name] = {...config.providers[name], ...edits};
  if (prompt !== undefined) {
    config.is_custom_prompt = !promptIsDefault(prompt, config.default_prompt);
    config.prompt = config.is_custom_prompt ? prompt : config.default_prompt;
  }
  return config;
}

async function saveSettings(event) {
  event.preventDefault();
  const changes = settingsPatch();
  if (settings.loading || settings.saving || !Object.keys(changes).length) return;
  settings.saving = true;
  settingsFeedback("settings-save-status", "");
  updateSettingsState();
  try {
    applySettings(live ? await dashboardRequest("/api/agent/config", changes) : applyDemoSettings(changes));
    settingsFeedback("settings-save-status", live ? "设置已保存" : "已保存为本页演示设置", "ok");
    if (live && Object.hasOwn(changes, "reply_remind_after_hours")) {
      analysisHistory.records.clear();
      analysisHistory.pages.clear();
      loadAnalysisRoster(true);
      if (selected) loadAnalyses(selected.id).then(() => syncContextIsland()).catch(() => {});
      if (analysisWorkspace.chat) loadAnalyses(analysisWorkspace.chat);
    }
  } catch (error) {
    settingsFeedback("settings-save-status", "保存失败 · " + agentErrorMessage(error.message), "error");
  } finally {
    settings.saving = false;
    updateSettingsState();
  }
}

function demoModelInfo() {
  const config = settings.saved || DEMO_SETTINGS;
  const provider = config.providers[config.provider];
  return {provider: config.provider, model: provider.model || config.provider, duration_ms: 340,
    usage: provider.type === "anthropic" ? {input_tokens: 173, output_tokens: 56} : {}};
}

async function rerunDemoAnalysis(record) {
  await new Promise(resolve => setTimeout(resolve, 260));
  const config = settings.saved || DEMO_SETTINGS;
  const messages = record.detail?.messages || [];
  const id = `demo-${Date.now()}`;
  const result = record.result ? {...record.result, topics: (record.result.topics || []).map((topic, index) => ({...topic, id: `${id}:${index + 1}`}))}
    : {summary: "体验反馈群提交了一条加载慢的反馈。", category: "alert", priority: "medium",
      needs_reply: false, reason: "群里有人补充了复现步骤。", action_items: ["查看录屏和复现步骤"], suggested_reply: "", topics: []};
  let index = 0;
  return {...record, ...demoModelInfo(), id, source: "manual", created_at: Date.now(), error: null, result,
    detail: {messages, input_messages: messages.length, system_prompt: config.prompt.replaceAll("{me}", "我"),
      prompt: messages.map(message => `${record.message_ids.includes(message.id) ? `【新】#${++index} ` : ""}${message.author}：${message.text}`).join("\n")}};
}

async function trySettings() {
  if (!settings.saved || settings.testing || settings.saving || settings.loading) return;
  const sample = byId("settings-sample");
  const result = byId("settings-try-result");
  result.hidden = true;
  settings.testing = true;
  settingsFeedback("settings-try-status", "正在使用已保存的设置试跑…");
  updateSettingsState();
  try {
    const test = live ? await dashboardRequest("/api/agent/test", {text: sample.value}) : {
      ...demoModelInfo(), result: {...DEMO_REQUEST, summary: sample.value.trim() || sample.defaultValue},
    };
    const meta = [test.provider, test.model || "模型未上报", durationLabel(test.duration_ms),
      `输入 Token ${test.usage?.input_tokens?.toLocaleString() ?? "—"}`,
      `输出 Token ${test.usage?.output_tokens?.toLocaleString() ?? "—"}`];
    result.replaceChildren(element("p", "analysis-meta num", meta.join(" · ")));
    renderAnalysisResult(test.result, result);
    result.hidden = false;
    settingsFeedback("settings-try-status", live ? "试跑完成" : "演示结果");
  } catch (error) {
    settingsFeedback("settings-try-status", "试跑失败 · " + agentErrorMessage(error.message), "error");
  } finally {
    settings.testing = false;
    updateSettingsState();
  }
}

async function analyzeChat(chat, fromConversation = false) {
  const key = `chat:${chat?.id}`;
  if (!chat || (live && !live.online) || analysisRuns.has(key)) return;
  analysisRuns.add(key);
  chat.analyzing = true;
  if (fromConversation) byId("analyze-toggle").disabled = true;
  else renderAnalyses();
  showToast("正在分析最近收到的消息…");
  const current = analysisHistory;
  try {
    const record = live ? await dashboardRequest("/api/analyze", {chat: chat.id, skip_analyzed: true})
      : await rerunDemoAnalysis([...current.records.values()].filter(row => row.chat === chat.id).sort(analysisOrder)[0]);
    if (fromConversation && selected === chat && view === "chat") {
      setView("analysis");
      byId("analysis-view").scrollTop = 0;
    }
    if (analysisHistory === current) showNewAnalysis(record);
    else if (view === "analysis") loadAnalysisRoster(true);
  } catch (error) {
    showToast("分析没有完成：" + agentErrorMessage(error.message));
  } finally {
    analysisRuns.delete(key);
    chat.analyzing = false;
    if (selected === chat && view === "chat") renderConversation();
    if (view === "analysis") renderAnalyses();
  }
}

async function flushAnalysisQueue(chat) {
  const key = `queue:${chat}`;
  const summary = analysisHistory.summaries.get(chat);
  if (!live || !summary?.queue?.count || summary.queue.sealed || analysisRuns.has(key)) return;
  const current = analysisHistory;
  analysisRuns.add(key);
  renderAnalyses();
  if (typeof syncContextIsland === "function") syncContextIsland();
  try {
    const record = await dashboardRequest("/api/analyses/flush", {chat});
    if (analysisHistory === current) {
      const latest = current.summaries.get(chat);
      if (latest?.queue?.batch_id === record.id) latest.queue = null;
      rememberAnalysis(record);
    }
    showToast(`已分析队列中的 ${record.message_ids.length} 条消息`);
  } catch (error) {
    showToast("队列分析失败 · " + agentErrorMessage(error.message));
  } finally {
    analysisRuns.delete(key);
    if (view === "analysis") renderAnalyses();
    refreshAnalysisQueue();
    if (typeof syncContextIsland === "function") syncContextIsland();
  }
}

let queueRefreshTimer;
function refreshAnalysisQueue() {
  if (queueRefreshTimer) return;
  queueRefreshTimer = setTimeout(() => {
    queueRefreshTimer = null;
    loadAnalysisRoster(true);
  }, 180);
}

let agentPanelTimer;
let agentPanelLoading = false;

async function loadAgentPanel() {
  if (agentPanelLoading) return;
  agentPanelLoading = true;
  try {
    const state = live ? await dashboardRequest("/api/agent") : {webhooks: [], agent: {
      ...(settings.saved || DEMO_SETTINGS), ...demoModelInfo(), last_hour: {count: analysisHistory.records.size},
    }};
    const agent = state.agent;
    const fields = [
      ["状态", agent.enabled ? "已开启" : "已关闭"],
      ["提供方", agent.provider + (agent.model ? " · " + agent.model : "")],
      ["安静多久后分析", agent.debounce_seconds % 60 === 0 ? agent.debounce_seconds / 60 + " 分钟" : agent.debounce_seconds + " 秒"],
      ["静默衰减规则", agent.decay_step_messages && agent.debounce_seconds > agent.min_debounce_seconds
        ? `每攒 ${agent.decay_step_messages} 条 ×75%，下限 ${quietMinutes(agent.min_debounce_seconds)}` : "当前不衰减"],
      ["最少积累条数", `${agent.min_messages ?? "—"} 条` + (agent.bypass_min_for_direct ? " · 私聊、@我和回复我可跳过门槛" : "")],
      ["正在积累", `${agent.accumulating_chats ?? 0} 个会话 · ${agent.accumulating_messages ?? 0} 条消息`],
      ["待分析", `${(agent.queued ?? 0) - (agent.accumulating ?? 0)} 批 · ${(agent.queued_messages ?? 0) - (agent.accumulating_messages ?? 0)} 条消息`],
      ["最近 1 小时", agent.last_hour.count + " 次" + (agent.last_hour.avg_ms ? "，平均 " + (agent.last_hour.avg_ms / 1000).toFixed(1) + " 秒" : "")
        + (agent.last_hour.errors ? "，失败 " + agent.last_hour.errors : "")],
      ["最近错误", agent.last_error ? agent.last_error.error : "无"],
    ];
    byId("agent-panel").replaceChildren(...fields.map(([name, value]) => {
      const item = element("div", "");
      item.append(element("dt", "", name), element("dd", "", value));
      return item;
    }));
    const hooks = state.webhooks.map(hook => {
      const row = element("tr");
      row.append(element("td", "", hook.url + (hook.enabled ? "" : "（已停用）")), element("td", "", hook.events.join(", ")),
        element("td", "num r", String(hook.deliveries.delivered)), element("td", "num r", String(hook.deliveries.pending)),
        element("td", "num r", String(hook.deliveries.failed)));
      return row;
    });
    byId("webhook-rows").replaceChildren(...(hooks.length ? hooks : [emptyRow("还没有 webhook，可用 persona webhooks add 添加", 5)]));
  } catch {
    byId("agent-panel").replaceChildren(element("p", "empty", "分析状态读取失败"));
  } finally {
    agentPanelLoading = false;
  }
}

function emptyRow(text, span) {
  const row = element("tr", "");
  const cell = element("td", "empty", text);
  cell.colSpan = span;
  row.append(cell);
  return row;
}

// 表情回应和正文共用当前数据源的表情目录
const PALETTE = ["THUMBSUP", "OK", "DONE", "JIAYI", "THANKS", "APPLAUSE", "HEART", "LOL", "Get", "MUSCLE", "FINGERHEART", "SMILE"];

function reactionLabel(type) {
  const key = emojiKeyOf(type);
  if (key) return emojiImage(key);
  const fallback = element("span", "key", /^\d{10,}$/.test(type) ? "自定义表情" : type);
  fallback.title = type;
  return fallback;
}

// 附加信息只出现在消息旁，正文、引用和分析文案不拼入词条标识。
function appendExtensions(meta, message) {
  const entries = message.extensions;
  if (!Array.isArray(entries) || !entries.length) return;
  const labels = new Map([["baike", "百科"], ["calendar", "日程"]]);
  const label = entries.length === 1 ? labels.get(entries[0].kind) : null;
  const button = element("button", "msg-extra", label || "扩展");
  button.type = "button";
  button.setAttribute("aria-label", "查看消息扩展信息");
  button.setAttribute("aria-expanded", "false");
  const panel = element("div", "msg-extra-panel");
  panel.setAttribute("popover", "auto");
  panel.setAttribute("role", "region");
  panel.setAttribute("aria-label", "消息扩展信息");
  panel.id = "msg-extra-" + nextEventId++;
  button.setAttribute("aria-controls", panel.id);
  for (const entry of entries) {
    panel.append(element("strong", "", labels.get(entry.kind) || "扩展 · " + entry.kind));
    if (!entry.items?.length) panel.append(element("p", "", "暂未解析此扩展"));
    for (const item of entry.items || []) {
      const line = element("p", "", item.term);
      if (item.ref) line.append(element("code", "", item.ref));
      panel.append(line);
    }
  }
  let timer, pinned = false;
  const show = () => {
    clearTimeout(timer);
    if (panel.matches(":popover-open")) return;
    panel.showPopover();
    button.setAttribute("aria-expanded", "true");
    const box = button.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(box.left, innerWidth - panel.offsetWidth - 8)) + "px";
    const top = box.bottom + 5 + panel.offsetHeight < innerHeight ? box.bottom + 5 : box.top - panel.offsetHeight - 5;
    panel.style.top = Math.max(8, top) + "px";
  };
  const hide = () => {
    clearTimeout(timer);
    if (panel.matches(":popover-open")) panel.hidePopover();
    pinned = false;
    button.setAttribute("aria-expanded", "false");
  };
  const leave = () => {
    clearTimeout(timer);
    if (!pinned) timer = setTimeout(hide, 160);
  };
  button.onpointerenter = show;
  button.onfocus = show;
  button.onblur = leave;
  button.onpointerleave = leave;
  panel.onpointerenter = () => clearTimeout(timer);
  panel.onpointerleave = leave;
  button.onclick = () => {
    if (pinned) hide();
    else { show(); pinned = true; }
  };
  panel.ontoggle = () => { if (!panel.matches(":popover-open")) hide(); };
  meta.append(button, panel);
}

function messageActions(message) {
  const actions = element("span", "msg-actions");
  const reply = element("button", "", "回复");
  reply.type = "button";
  reply.addEventListener("click", () => startReply(message));
  const react = element("button", "", "表情");
  react.type = "button";
  react.addEventListener("click", event => openPicker(event.currentTarget, message));
  actions.append(reply, react);
  return actions;
}

function reactionRow(message) {
  const row = element("div", "reactions");
  for (const reaction of message.reactions) {
    const chip = element("button", "reaction" + (reaction.mine ? " mine" : ""));
    chip.type = "button";
    chip.title = reaction.mine ? "取消我的回应" : "也这样回应";
    chip.append(reactionLabel(reaction.type), element("span", "num", String(reaction.count)));
    chip.addEventListener("click", () => toggleReaction(message, reaction.type));
    row.append(chip);
  }
  return row;
}

function messageRow(message, previous, unreadSet, dated = false) {
  const mine = message.direction === "sent";
  const follows = previous && (previous.sender_id || previous.author) === (message.sender_id || message.author)
    && message.time - previous.time < 180000;
  const row = element("article", "msg" + (mine ? " mine" : "") + (follows ? " follow" : ""));
  if (unreadSet.has(message)) row.classList.add("unread");
  if (message.id && message.id === arrivedId) row.classList.add("arrive");
  if (!mine && !follows) {
    row.append(avatarImage(element("span", "avatar sm " + message.color, message.author.slice(0, 1)), message.avatar));
  }
  const body = element("div", "msg-body");
  const meta = element("div", "msg-meta");
  if (!follows) meta.append(element("span", "who", message.author));
  // 时间线里日期写在分隔线上，话题群没有分隔线，时间带日期
  meta.append(element("time", "num", !live ? timeAt(message.time) : dated ? messageTime(message.time) : shortClock.format(message.time || 0)));
  if (!mine && (!live || message.receipt)) meta.append(latencyButton(selected, message, live ? "入库 " : "回调 "));
  appendExtensions(meta, message);
  if (message.simulated) meta.append(element("span", "local-note", "原型内发送"));
  if (live && message.id && !message.text?.startsWith("消息已")) meta.append(messageActions(message));
  body.append(meta);
  if (message.reply_to) {
    const quote = element("button", "quote-ref");
    quote.type = "button";
    quote.title = "点击跳转到原消息：" + (message.reply_to.text || "");
    const qText = textWithEmoji("span", "quote-ref-text", "回复 " + message.reply_to.author + "：" + message.reply_to.text);
    const qJump = element("span", "quote-ref-jump", "↗");
    qJump.setAttribute("aria-hidden", "true");
    quote.append(qText, qJump);
    quote.addEventListener("click", () => jumpToReferencedMessage(message.reply_to.id));
    body.append(quote);
  }
  body.append(messageBubble(message, selected?.id));
  if (message.reactions?.length) body.append(reactionRow(message));
  row.append(body);
  if (message.id) row.dataset.id = message.id;
  if (unreadSet.has(message)) row.dataset.unread = "1";
  return row;
}

// 话题群按话题分组：根消息在上，回复按时间排在下面
function topicNodes(chat, unreadSet) {
  const topics = new Map((chat.topics || []).map(topic => [topic.id, {...topic, messages: []}]));
  for (const message of chat.messages) {
    const key = message.thread || message.id;
    if (!topics.has(key)) topics.set(key, {id: key, messages: []});
    topics.get(key).messages.push(message);
  }
  const groups = [...topics.values()].filter(topic => topic.messages.length);
  const started = topic => topic.messages.find(message => message.id === topic.id)?.time ?? topic.messages[0].time ?? 0;
  groups.sort((a, b) => started(a) - started(b));
  return groups.map(topic => {
    const box = element("section", "topic");
    const root = topic.messages.find(message => message.id === topic.id) || topic.messages[0];
    box.append(messageRow(root, null, unreadSet, true));
    const replies = topic.messages.filter(message => message !== root);
    if (replies.length) {
      const list = element("div", "topic-replies");
      let previous = null;
      for (const reply of replies) {
        list.append(messageRow(reply, previous, unreadSet, true));
        previous = reply;
      }
      box.append(list);
    }
    const total = Number.isInteger(topic.reply_count) ? topic.reply_count : replies.length;
    const foot = total === 0 ? "暂无回复" : total > replies.length
      ? "共 " + total + " 条回复，显示最近 " + replies.length + " 条" : total + " 条回复";
    box.append(element("p", "topic-foot", foot));
    return box;
  });
}

function syncLabel(stamp) {
  if (!stamp) return "";
  const age = Date.now() - stamp;
  return age < 60000 ? "刚刚同步" : "同步于 " + timeAt(stamp).slice(0, 5);
}

function renderConversation(prepend = false) {
  const transcript = byId("transcript");
  const scrollTop = transcript.scrollTop;
  const scrollHeight = transcript.scrollHeight;
  const followLatest = !live || renderedChat !== selected || transcript.scrollHeight - transcript.clientHeight - scrollTop < 24;
  renderedChat = selected;
  const pin = byId("pin-toggle");
  pin.hidden = !selected;
  pin.disabled = Boolean(live && (!live.online || live.pinBusy));
  pin.setAttribute("aria-pressed", String(Boolean(selected?.watched)));
  pin.textContent = selected?.watched ? "取消 Pin" : "Pin";
  pin.title = selected?.watched ? "取消此会话的后台监听" : "Pin 后在后台监听此会话";
  const readToggle = byId("read-toggle");
  const muteToggle = byId("mute-toggle");
  const analyzeToggle = byId("analyze-toggle");
  const backfillToggle = byId("backfill-toggle");
  readToggle.hidden = muteToggle.hidden = !selected;
  analyzeToggle.hidden = backfillToggle.hidden = !selected || !live;
  if (selected && live) {
    analyzeToggle.replaceChildren(icon("spark"));
    analyzeToggle.disabled = Boolean(!live.online || selected.analyzing);
    backfillToggle.replaceChildren(icon("history"));
    backfillToggle.disabled = Boolean(!live.online);
  }
  if (selected) {
    const unread = hasUnread(selected);
    readToggle.hidden = live?.readMode === "manual" && !unread;
    readToggle.replaceChildren(icon(unread ? "read" : "unread"));
    readToggle.title = unread ? "标为已读" : "标为未读";
    readToggle.setAttribute("aria-label", readToggle.title);
    const muteState = muteInfo(selected);
    muteToggle.className = "head-action labeled" + (muteState.buttonClass ? " " + muteState.buttonClass : "");
    muteToggle.replaceChildren(icon(muteState.buttonGlyph), document.createTextNode(muteState.buttonText));
    muteToggle.title = muteState.buttonTitle;
    muteToggle.setAttribute("aria-label", muteState.buttonText + "：" + muteState.buttonTitle);
    muteToggle.setAttribute("aria-pressed", String(Boolean(selected.muted)));
    readToggle.disabled = muteToggle.disabled = Boolean(live && !live.online);
  }
  if (!selected) {
    byId("current-title").textContent = "暂无会话";
    byId("current-avatar").hidden = true;
    byId("current-meta").textContent = "";
    byId("current-status").hidden = true;
    byId("transcript-inner").replaceChildren(element("p", "empty", live?.online ? "从左侧选择一个会话" : "等待 Persona 会话"));
    if (typeof syncContextIsland === "function") syncContextIsland();
    return;
  }
  const head = avatar(selected);
  head.id = "current-avatar";
  head.setAttribute("aria-hidden", "true");
  byId("current-avatar").replaceWith(head);
  byId("current-title").textContent = selected.name;
  const topicMode = selected.history_mode === "threads";
  const count = topicMode ? (selected.topics?.length || 0) + " 个话题" : selected.messages.length + " 条";
  const historyLabel = selected.olderLoaded ? "已显示 " : "最近 ";
  const synced = live ? (selected.syncing ? "正在同步" : syncLabel(selected.observed_at)) : "";
  const metaEl = byId("current-meta");
  const metaText = [selected.kind, historyLabel + count, synced].filter(Boolean).join(" · ");
  const headMute = muteTag(selected, {head: true});
  metaEl.className = "thread-meta thread-meta-wrap";
  metaEl.replaceChildren(document.createTextNode(metaText), ...(headMute ? [headMute] : []));
  byId("current-status").className = statusClass[selected.status] || "status";
  byId("current-status").hidden = false;
  byId("current-status").textContent = selected.status;

  const received = selected.messages.filter(message => message.direction === "received");
  let unread = hasUnread(selected) && !topicMode ? selected.unread : 0;
  let firstUnread = unread > 0 ? received.at(-Math.min(unread, received.length)) : null;
  let unreadSet = new Set(unread > 0 ? received.slice(-unread) : []);
  // 有消息位置时按已读位置判断：位置在已读位置之后、计入未读的消息是未读；新消息分隔线停在打开会话时的位置
  const readPosition = selected.read_position;
  if (live && !topicMode && Number.isInteger(readPosition) && received.some(message => Number.isInteger(message.position))) {
    const counted = received.filter(message => Number.isInteger(message.position) && message.is_badged !== false);
    unreadSet = new Set(hasUnread(selected) ? counted.filter(message => message.position > readPosition) : []);
    const divider = Number.isInteger(selected.dividerPosition) ? selected.dividerPosition : readPosition;
    const fresh = counted.filter(message => message.position > divider);
    firstUnread = fresh[0] || null;
    // 第一条已加载的消息就是新的时，更早还有没加载的新消息，条数按打开时的未读数
    unread = fresh.length && fresh[0] === counted[0] ? Math.max(fresh.length, selected.dividerCount || 0) : fresh.length;
  }
  const nodes = live ? [] : [element("p", "divider", "今天")];
  if (live && selected.nextBefore) {
    const more = element("div", "history-more");
    const button = element("button", "", selected.loadingOlder ? "读取中…" : topicMode ? "加载更早话题" : "加载更多");
    button.type = "button";
    button.setAttribute("aria-label", topicMode ? "加载更早话题" : "加载更早消息");
    button.disabled = Boolean(selected.loading || !live.online);
    button.addEventListener("click", () => loadHistory(selected, {older: true}));
    more.append(button);
    nodes.push(more);
  }
  if (live && !selected.messages.length) {
    nodes.push(element("p", "empty", selected.loadError || (selected.loading ? "读取最近消息…" : "暂无可展示消息")));
  }
  if (live && (selected.hasGaps || selected.olderGaps)) nodes.push(element("p", "divider", "有些消息暂时没读到"));
  if (topicMode) {
    nodes.push(...topicNodes(selected, unreadSet));
  } else {
    let previous = null;
    selected.messages.forEach(message => {
      if (live && message.time && new Date(previous?.time).toDateString() !== new Date(message.time).toDateString()) {
        nodes.push(element("p", "divider", dayLabel(message.time)));
        previous = null;
      }
      if (message === firstUnread) {
        nodes.push(element("p", "divider fresh", unreadLabelFor(unread) + " 条新消息"));
        previous = null;
      }
      nodes.push(messageRow(message, previous, unreadSet));
      previous = message;
    });
  }
  byId("transcript-inner").replaceChildren(...nodes);
  const scrollAfterPrepend = scrollTop + transcript.scrollHeight - scrollHeight;
  transcript.scrollTop = prepend ? scrollAfterPrepend : (followLatest ? transcript.scrollHeight : scrollTop);
  // 打开有未读的会话时，从第一条新消息读起
  if (live && selected.scrollToUnread && selected.messages.length) {
    selected.scrollToUnread = false;
    const divider = byId("transcript-inner").querySelector(".divider.fresh");
    if (divider) transcript.scrollTop = Math.max(0, divider.offsetTop - transcript.offsetTop - 12);
  }
  arrivedId = null;
  watchUnread();
  if (typeof syncContextIsland === "function") syncContextIsland();
}

// 只有自动模式观察消息可见性。手动模式只在点击「标为已读」时提交。
const visibleUnread = new Set();
let readTimer = null;
const readObserver = live ? new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.target.isConnected) continue;
    const visibleHeight = Math.min(entry.boundingClientRect.height, entry.rootBounds?.height ?? Infinity);
    if (entry.isIntersecting && visibleHeight > 0 && entry.intersectionRect.height >= visibleHeight * .6)
      visibleUnread.add(entry.target.dataset.id);
    else visibleUnread.delete(entry.target.dataset.id);
  }
  scheduleRead();
}, {root: byId("transcript"), threshold: [0, .1, .2, .3, .4, .5, .6]}) : null;

const autoReadSettings = { group: true, dm: false };
try {
  const g = localStorage.getItem("persona.autoRead.group");
  const d = localStorage.getItem("persona.autoRead.dm");
  if (g === "0" || g === "1") autoReadSettings.group = g === "1";
  if (d === "0" || d === "1") autoReadSettings.dm = d === "1";
} catch {}

function shouldAutoSyncRead(chat) {
  if (!live || !chat) return false;
  const isGroup = chat.kind === "普通群" || chat.kind === "话题群";
  return isGroup ? autoReadSettings.group : autoReadSettings.dm;
}

let readWholeChatPending = false;
function watchUnread() {
  if (!readObserver) return;
  clearTimeout(readTimer);
  readObserver.disconnect();
  visibleUnread.clear();
  readWholeChatPending = false;
  const chat = activeChat() || selected;
  if (!shouldAutoSyncRead(chat) || !hasUnread(chat)) return;
  const rows = byId("transcript-inner").querySelectorAll("[data-unread]");
  if (rows.length) {
    for (const row of rows) readObserver.observe(row);
  } else if (live.readMode === "manual" && chat.loaded) {
    readWholeChatPending = true;
    scheduleRead();
  }
}

function scheduleRead() {
  clearTimeout(readTimer);
  const chat = activeChat();
  if (!shouldAutoSyncRead(chat) || (!visibleUnread.size && !readWholeChatPending)) return;
  readTimer = setTimeout(reportRead, 700);
}

async function reportRead() {
  const chat = activeChat();
  if (!chat || !shouldAutoSyncRead(chat) || !live.online || chat.readBusy || chat.markingRead || chat.readRetry || !hasUnread(chat)) return;
  // 后端运行在 --manual-read / 本地桌面模式时，/api/read 拒绝带 message/messages 的滚动已读，仅接受整会话标为已读 {chat, read: true}
  if (live.readMode === "manual") {
    if (!visibleUnread.size && !readWholeChatPending) return;
    chat.readBusy = true;
    try {
      const viewData = await dashboardRequest("/api/read", {chat: chat.id, read: true});
      Object.assign(chat, {read_at: 0, seen_position: null, dot: false});
      updateLiveChat(viewData);
      renderList();
    } catch {
      showToast("已读没有同步到飞书，稍后会再试");
      chat.readRetry = setTimeout(() => {
        chat.readRetry = null;
        if (selected === chat) watchUnread();
      }, 30000);
    } finally {
      chat.readBusy = false;
      if (selected === chat && view === "chat") renderConversation();
    }
    return;
  }
  // If the desktop stays behind, don't keep resubmitting the same position on every refresh.
  const through = Math.max(chat.read_position ?? -1, chat.submittedPosition ?? -1);
  const seen = chat.messages.filter(message => visibleUnread.has(message.id) && Number.isInteger(message.position)
    && message.position > through && message.is_badged !== false);
  if (!seen.length) return;
  const last = seen.reduce((top, message) => message.position > top.position ? message : top);
  const ids = seen.filter(message => message.read_by_me !== true).map(message => message.id);
  chat.readBusy = true;
  try {
    const result = await dashboardRequest("/api/read", {chat: chat.id, read: true, message: last.id, messages: ids});
    chat.submittedPosition = last.position;
    for (const message of seen) message.read_by_me = true;
    const position = result.read_position ?? last.position;
    if (position > (chat.read_position ?? -1)) {
      chat.read_position = position;
      const sameHead = chat.last_position === result.last_position;
      const remaining = chat.messages.filter(message => message.direction === "received" && message.is_badged !== false
        && Number.isInteger(message.position) && message.position > position).length;
      chat.unread = sameHead && Number.isInteger(result.unread) ? result.unread : remaining;
      if (Number.isInteger(result.last_position) && chat.last_position > result.last_position && chat.last_position > position)
        chat.unread = Math.max(chat.unread, 1);
      chat.dot = false;
    }
    renderList();
  } catch {
    showToast("已读没有同步到飞书，稍后会再试");
    chat.readRetry = setTimeout(() => {
      chat.readRetry = null;
      if (selected === chat) watchUnread();
    }, 30000);
  } finally {
    chat.readBusy = false;
    if (selected === chat && view === "chat") renderConversation();
  }
}

function refreshReading() {
  renderList();
  if (live && activeChat()) watchUnread();
}
window.addEventListener("focus", refreshReading);
window.addEventListener("blur", refreshReading);
document.addEventListener("visibilitychange", refreshReading);
narrowChat.addEventListener("change", refreshReading);

// 引用回复：回复框上方显示被引用的消息，发送时带上它的 ID
function startReply(message) {
  if (!live || !selected) return;
  live.replyTo = {chat: selected.id, id: message.id, author: message.author, text: message.text, thread: message.thread || null};
  renderReplyQuote();
  syncComposer();
  byId("reply-text").focus();
}

function renderReplyQuote() {
  const quote = live?.replyTo && live.replyTo.chat === selected?.id ? live.replyTo : null;
  byId("reply-quote").hidden = !quote;
  if (quote) byId("reply-quote-text").replaceChildren(...emojiNodes("回复 " + quote.author + "：" + quote.text));
}

let pickerFor = null;
function openPicker(anchor, message) {
  closePicker();
  const picker = element("div", "picker");
  picker.id = "reaction-picker";
  for (const type of PALETTE) {
    const button = element("button", "");
    button.append(reactionLabel(type));
    button.type = "button";
    button.title = emojiCatalog.emojis[type] || type;
    button.addEventListener("click", () => {
      closePicker();
      toggleReaction(message, type);
    });
    picker.append(button);
  }
  document.body.append(picker);
  const box = anchor.getBoundingClientRect();
  picker.style.left = Math.min(window.innerWidth - 170, box.left) + "px";
  picker.style.top = (box.bottom + 4) + "px";
  pickerFor = message.id;
}
function closePicker() {
  byId("reaction-picker")?.remove();
  pickerFor = null;
}
document.addEventListener("click", event => {
  if (pickerFor && !event.target.closest("#reaction-picker, .msg-actions")) closePicker();
});

// 表情回应：先在页面上更新，再核对当前账号的回应记录
const pendingReactions = new Set();
async function toggleReaction(message, type) {
  const chat = selected;
  if (!live || !chat || !live.online) return;
  const operation = [chat.id, message.id, type].join("/");
  if (pendingReactions.has(operation)) return;
  pendingReactions.add(operation);
  const reactions = message.reactions || [];
  const existing = reactions.find(row => row.type === type);
  const remove = Boolean(existing?.mine);
  if (existing) {
    existing.count += remove ? -1 : 1;
    existing.mine = !remove;
  } else {
    reactions.push({type, count: 1, mine: true});
  }
  message.reactions = reactions.filter(row => row.count > 0);
  renderConversation();
  try {
    const result = await dashboardRequest("/api/react", {chat: chat.id, message: message.id, type, remove});
    if (!["read_back_verified", "accepted"].includes(result.status)) {
      showToast(result.reason === "receipt_timeout" ? "5 秒内未确认回应，请查看当前状态" : "回应暂未确认");
      loadHistory(chat);
    }
  } catch (error) {
    showToast("回应没有成功：" + error.message);
    loadHistory(chat);
  } finally {
    pendingReactions.delete(operation);
  }
}

function openEvent(chat, message) {
  const label = byId("event-label");
  label.replaceChildren(chat.name + " · " + message.author + " · ", element("code", "", "evt-" + message.id));
  byId("event-quote").textContent = message.text;
  const receipt = message.receipt;
  byId("event-total").textContent = live ? (receipt?.write_ms == null ? "—" : receipt.write_ms + " ms") : message.latency + " ms";
  if (live) {
    byId("event-caption").textContent = "回调到看板入库";
    byId("event-foot").textContent = "计时从看板收到回调开始。";
  }
  const phases = live ? [
    ["回调进入看板", receipt.received, "起点"],
    ["看板 SQLite 入库", receipt.write_ms == null ? null : receipt.received + Math.round(receipt.write_ms),
      receipt.write_ms == null ? "—" : "+" + receipt.write_ms + " ms"],
  ] : [
    ["网页收到", message.time, "起点"],
    ["SQLite 入库", message.time + message.stored, "+" + message.stored + " ms"],
    ["HTTP 回调确认 2xx", message.time + message.latency, "+" + (message.latency - message.stored) + " ms"]
  ];
  byId("event-steps").replaceChildren(...phases.map(([name, stamp, delta]) => {
    const step = element("li", "");
    step.append(element("span", "step-name", name), element("span", "step-delta", delta), element("time", "step-time", stamp == null ? "—" : preciseTime(stamp)));
    return step;
  }));
  const dialog = byId("event-dialog");
  if (!dialog.open) dialog.showModal();
}

function renderBackendCopy() {
  const local = live?.session?.backend === "local-db";
  byId("login-title").textContent = local ? "本地数据源" : "网页登录";
  byId("login-checked-caption").textContent = local ? "最近数据源校验" : "最近登录校验";
  byId("login-token-row").hidden = local;
  byId("login-expiry-row").hidden = local;
  byId("memory-title").textContent = local ? "进程内存" : "浏览器内存";
  byId("memory-figure").title = local
    ? "Persona 本地服务常驻物理内存（无 Chromium）"
    : "浏览器进程树与 Playwright 驱动的物理内存之和";
  byId("stat-login-label").textContent = local ? "数据源" : "登录";
  byId("stat-memory-label").textContent = local ? "进程" : "内存";
  byId("stat-login").closest(".stat").title = local ? "本地数据源状态" : "网页登录状态";
  byId("stat-memory").closest(".stat").title = local ? "本地服务常驻内存" : "浏览器进程常驻内存";
}

function renderRuntime() {
  renderBackendCopy();
  if (live) {
    renderLiveRuntime();
    renderMetrics();
    renderMemory();
    return;
  }
  const received = chats.flatMap(chat => chat.messages
    .filter(message => message.direction === "received")
    .map(message => ({chat, message})))
    .sort((a, b) => b.message.time - a.message.time);
  byId("callback-time").textContent = received.length ? "最近确认 " + preciseTime(received[0].message.time + received[0].message.latency) : "";
  byId("deliveries").replaceChildren(...received.slice(0, 9).map(({chat, message}) => {
    const row = element("tr");
    const who = element("td");
    const whoWrap = element("span", "who-cell");
    whoWrap.append(avatar(chat, "xs"), chat.name);
    who.append(whoWrap);
    const callback = element("td", "r");
    callback.append(latencyButton(chat, message, ""));
    row.append(who, element("td", "", message.author), element("td", "num", timeAt(message.time)),
      element("td", "num r", message.stored + " ms"), callback, element("td", "r ok-cell", "已投递"));
    return row;
  }));
}

function renderMemory() {
  renderBackendCopy();
  if (live) {
    const local = live.session.backend === "local-db";
    const memory = live.session.memory_mb;
    const parts = local
      ? [{name: "Persona 本地服务", value: memory?.worker ?? 0, color: "c-driver"}]
      : memory ? [
      {name: "Chromium 进程树", value: memory.chromium, color: "c-main"},
      {name: "Playwright 驱动", value: memory.driver, color: "c-render"},
      {name: "Persona worker", value: memory.worker, color: "c-driver"},
    ] : [];
    const total = parts.reduce((sum, item) => sum + item.value, 0);
    byId("memory-detail").textContent = memory ? total : "—";
    byId("memory-unit").hidden = !memory;
    byId("memory-bar").hidden = !memory;
    byId("memory-sampled").hidden = !live.session.memory_sampled_at;
    byId("memory-sampled").textContent = timeAt(live.session.memory_sampled_at) + " 采样";
    byId("memory-caption").textContent = local
      ? "本地 DB 镜像 + WAL 监听常驻内存（无 Chromium）"
      : memory ? "Playwright worker 进程树的物理内存"
      : live.session.backend === "orca" ? "Orca 页面模式不采集" : "待采集";
    byId("memory-bar").replaceChildren(...parts.map(item => {
      const segment = element("span", item.color);
      segment.style.flexGrow = item.value;
      return segment;
    }));
    byId("memory-rows").replaceChildren(...parts.map(item => {
      const row = element("div", "");
      const label = element("dt", "");
      label.append(element("span", "key " + item.color), item.name);
      row.append(label, element("dd", "", item.value + " MB"));
      return row;
    }));
    return;
  }
  const total = memory.reduce((sum, item) => sum + item.value, 0);
  byId("memory-detail").textContent = total;
  byId("memory-bar").replaceChildren(...memory.map(item => {
    const segment = element("span", item.color);
    segment.style.flexGrow = item.value;
    return segment;
  }));
  byId("memory-rows").replaceChildren(...memory.map(item => {
    const row = element("div", "");
    const label = element("dt", "");
    label.append(element("span", "key " + item.color), item.name);
    row.append(label, element("dd", "", item.value + " MB"));
    return row;
  }));
}

// 每条样本一根竖线，最慢的 5% 标成深黄，虚线为分位线
function drawChart(values, p95) {
  const canvas = byId("latency-chart");
  const {width, height} = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  const bottom = height - 1;
  const top = 4;
  const limit = Math.max(1, ...values) * 1.05;
  const y = value => bottom - (bottom - top) * value / limit;
  const step = width / values.length;
  const barWidth = Math.max(2, Math.min(7, step - 2));
  values.forEach((value, index) => {
    const x = index * step + (step - barWidth) / 2;
    const dark = document.body.getAttribute("data-mode") === "dark";
    const accent = getComputedStyle(document.body).getPropertyValue("--signal").trim() || "#0071e3";
    ctx.fillStyle = value >= p95 ? (dark ? "#fbbf24" : "#c77006") : index === values.length - 1 ? accent : (dark ? "rgba(148,163,184,0.34)" : "rgba(100,116,139,0.28)");
    ctx.beginPath();
    ctx.roundRect(x, y(value), barWidth, bottom - y(value), [2.5, 2.5, 0, 0]);
    ctx.fill();
  });
  ctx.strokeStyle = document.body.getAttribute("data-mode") === "dark" ? "rgba(255,255,255,0.12)" : "rgba(15,23,42,0.1)";
  ctx.beginPath();
  ctx.moveTo(0, bottom + .5);
  ctx.lineTo(width, bottom + .5);
  ctx.stroke();
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = "#b07514";
  ctx.beginPath();
  ctx.moveTo(0, Math.round(y(p95)) + .5);
  ctx.lineTo(width, Math.round(y(p95)) + .5);
  ctx.stroke();
}

function renderStats() {
  const values = currentSamples();
  const p95 = percentile(values, .95);
  byId("stat-received").textContent = numberReceived + " 条";
  byId("stat-latency").textContent = p95 == null ? "—" : p95 + " ms";
  const login = byId("stat-login");
  const session = live?.session || {};
  const local = live?.session?.backend === "local-db";
  const label = !live ? "有效" : session.login_required ? "需要登录"
    : local ? (live.online ? "就绪" : "待校验") : live.online ? "有效" : "待校验";
  login.textContent = label;
  login.parentElement.classList.toggle("warn", label !== "有效" && label !== "就绪");
  const memory = live ? session.memory_mb : null;
  const total = memory ? (local ? (memory.worker || 0) : memory.chromium + memory.driver + memory.worker)
    : (live ? null : 326);
  byId("stat-memory").textContent = total == null ? "—" : (total >= 1024 ? (total / 1024).toFixed(1) + " GB" : total + " MB");
}

function renderMetrics() {
  renderStats();
  byId("hour-total").textContent = numberReceived;
  const values = currentSamples();
  const p95 = percentile(values, .95);
  byId("p95-detail").textContent = p95 ?? "—";
  byId("latency-unit").hidden = !values.length;
  byId("latency-chart").hidden = !values.length;
  byId("sample-note").textContent = values.length
    ? values.length + " 条样本，最右为最新，深黄为最慢的 5%"
    : "暂无回调入库样本";
  if (values.length) drawChart(values, p95);
}

function setScope(onlyWatched) {
  watchOnly = onlyWatched;
  byId("scope-watch").setAttribute("aria-pressed", String(watchOnly));
  byId("scope-all").setAttribute("aria-pressed", String(!watchOnly));
  const kindWrap = byId("kind-menu-wrap");
  if (kindWrap) kindWrap.hidden = !live || watchOnly;
  byId("feed-kinds").hidden = true;
  if (watchOnly && !selected?.watched) {
    const first = chatRows().find(chat => chat.watched);
    if (first) selectChat(first, false);
  }
  renderList();
  if (live) {
    renderFeedNavigation();
    if (!watchOnly) loadFeed();
  }
}
const VIEWS = ["chat", "analysis", "history", "ama", "auto", "runtime", "settings"];
let lastPrimarySpace = "chat";
let lastAutopilotSub = "history";

function syncSpaceIndicator() {
  const nav = byId("space-switcher");
  const ind = byId("space-indicator");
  if (!nav || !ind) return;
  const active = nav.querySelector('button[aria-selected="true"]') || byId("chat-tab");
  if (!active) return;
  const r0 = nav.getBoundingClientRect();
  const r1 = active.getBoundingClientRect();
  if (r1.width > 0) {
    ind.style.width = r1.width + "px";
    ind.style.transform = `translateX(${r1.left - r0.left - 4}px)`;
  }
}

function setView(target, syncHash = true) {
  view = VIEWS.includes(target) ? target : "chat";
  closeRowActions();
  if (typeof closeAuxiliaryModals === "function") closeAuxiliaryModals(true);
  renderList();
  clearInterval(agentPanelTimer);

  const isOverlay = view === "runtime" || view === "settings";
  if (!isOverlay) {
    lastPrimarySpace = view;
    if (view === "history" || view === "ama" || view === "auto") lastAutopilotSub = view;
  }
  const primary = isOverlay ? lastPrimarySpace : view;
  const inAutopilot = primary === "history" || primary === "ama" || primary === "auto";
  const inHistory = primary === "history";

  byId("chat-tab").setAttribute("aria-selected", String(primary === "chat"));
  byId("analysis-tab").setAttribute("aria-selected", String(primary === "analysis"));
  byId("autopilot-tab").setAttribute("aria-selected", String(inAutopilot));
  byId("ama-tools-tab").setAttribute("aria-selected", String(inHistory));
  byId("ama-tab").setAttribute("aria-selected", String(primary === "ama"));
  byId("auto-tab").setAttribute("aria-selected", String(primary === "auto"));
  byId("runtime-tab").setAttribute("aria-selected", String(view === "runtime"));
  byId("settings-tab").setAttribute("aria-selected", String(view === "settings"));

  byId("chat-view").hidden = primary !== "chat";
  byId("analysis-view").hidden = primary !== "analysis";
  byId("autopilot-shell").hidden = !inAutopilot;
  byId("auto-view").hidden = primary !== "auto";
  byId("ama-view").hidden = primary !== "ama" && !inHistory;
  byId("ama-view").dataset.amaMode = inHistory ? "tools" : "rules";
  byId("runtime-view").hidden = view !== "runtime";
  byId("settings-view").hidden = view !== "settings";

  document.body.classList.toggle("runtime-open", view === "runtime");
  byId("overlay-scrim").classList.toggle("open", isOverlay);

  const activeEl = !isOverlay ? (inAutopilot ? byId("autopilot-shell") : byId(primary + "-view")) : null;
  if (activeEl) {
    activeEl.classList.remove("space-anim-enter");
    void activeEl.offsetWidth;
    activeEl.classList.add("space-anim-enter");
  }
  requestAnimationFrame(syncSpaceIndicator);

  const hash = "#" + view;
  if (syncHash && location.hash !== hash) history.pushState(null, "", hash);
  if (view !== "chat") clearTimeout(readTimer);
  if (view === "chat") {
    renderConversation();
  } else if (view === "analysis") {
    renderAnalyses();
    loadAnalysisRoster(true);
    if (byId("analysis-search").value.trim() && !analysisHistory.search.matches) searchAnalysisRoster();
  } else if (view === "auto") {
    loadAuto();
  } else if (view === "ama" || view === "history") {
    loadAma();
    if (view === "history") loadAmaRuns();
  } else if (view === "settings") {
    loadSettings();
  } else {
    renderRuntime();
    loadAgentPanel();
    if (live) agentPanelTimer = setInterval(loadAgentPanel, 5000);
  }
}
function syncViewFromHash() {
  setView(location.hash.slice(1), false);
}
function showToast(text) {
  const notice = byId("toast");
  notice.textContent = text;
  notice.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { notice.hidden = true; }, 2000);
}

async function dashboardRequest(path, body) {
  const headers = {"X-Persona-Dashboard": liveToken};
  const options = {headers, cache: "no-store"};
  if (body) {
    options.method = "POST";
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const result = await response.json();
  // A restarted dashboard issues a new page token. Reloading picks it up and keeps the selected chat.
  if (response.status === 403 && result.error === "dashboard_session_required") location.reload();
  if (!response.ok) throw new Error(result.error || "请求失败");
  return result;
}

function updateLiveChat(meta) {
  const chat = live.models.get(meta.id) || {messages: []};
  if ("unread" in meta && !("dot" in meta)) meta.dot = false;
  if (meta.last_id && chat.last_id !== meta.last_id) chat.loaded = false;
  const preview = meta.preview ?? chat.preview;
  if (chat.read_at > (meta.read_at || 0)) {
    const later = Number.isInteger(meta.last_position) && Number.isInteger(chat.seen_position)
      && meta.last_position > chat.seen_position;
    if (!later) Object.assign(meta, {unread: chat.unread, red_badge: chat.red_badge});
    Object.assign(meta, {read_at: chat.read_at, seen_position: chat.seen_position});
  }
  Object.assign(chat, meta, {preview});
  live.models.set(meta.id, chat);
  return chat;
}

function syncUnreadSpaceBadge() {
  const badge = byId("space-unread-badge");
  const larkBadge = byId("ch-lark-badge");
  if (!badge) return;
  const rows = typeof chatRows === "function" ? chatRows() : [];
  let total = 0;
  for (const c of rows) {
    if (typeof hasUnread === "function" ? hasUnread(c) : (c.unread > 0)) total += Math.max(1, c.unread || 0);
  }
  badge.hidden = total <= 0;
  badge.textContent = total > 99 ? "99+" : String(total);
  if (larkBadge) larkBadge.textContent = total > 0 ? total + " 未读" : "已连接";
}
function renderCounts() {
  byId("watched-count").textContent = live ? live.pinned.length : chats.filter(chat => chat.watched).length;
  byId("inbox-count").textContent = live ? (live.feedRows.length || "") : chats.length;
  syncUnreadSpaceBadge();
  if (view === "history" && (ama.allHistoryChats.length || ama.historyChats.length)) {
    renderAmaHistorySidebar();
    const active = (ama.allHistoryChats.length ? ama.allHistoryChats : ama.historyChats).find(c => c.chat === ama.selectedHistoryChat);
    if (active) amaFillAvatarEl(byId("ama-hist-ws-avatar"), active.chat, active.name, active.kind, active.avatar);
  }
}

function renderFeedNavigation() {
  byId("feed-nav").hidden = watchOnly;
  byId("feed-source").disabled = !live.online || live.feedBusy;
  byId("feed-more").hidden = !live.feedCursor && !live.feedBusy;
  byId("feed-more").disabled = !live.online || live.feedBusy;
  byId("feed-more").textContent = live.feedBusy ? "读取中…" : "加载更多";
  const kindShort = {focus: "精选", all: "全部", p2p: "私聊", groups: "提醒群", muted: "免打扰"};
  const kindLbl = byId("kind-trigger-label");
  if (kindLbl) kindLbl.textContent = kindShort[live.filter] || "精选";
  for (const button of byId("feed-kinds").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.dataset.kind === live.filter));
  }
  const note = byId("feed-synced");
  note.hidden = true;
  const stale = !live.online && live.feedObservedAt;
  const footerState = byId("roster-footer-state");
  if (footerState) {
    footerState.textContent = stale ? "离线缓存 · " + timeAt(live.feedObservedAt).slice(0, 5)
      : live.feedBusy ? "正在同步会话…" : (live.feedObservedAt ? syncLabel(live.feedObservedAt) : "本地镜像实时守护中");
    footerState.classList.toggle("stale", Boolean(stale));
  }
}

function feedQuery() {
  const source = byId("feed-source").value;
  const box = source.startsWith("box:");
  const query = new URLSearchParams({feed: box ? "inbox" : source, filter: live.filter});
  if (box) query.set("box", source.slice(4));
  return query;
}

function applyFeedPage(page, append = false) {
  const query = feedQuery();
  if (page.source !== query.get("feed") || (page.box || null) !== query.get("box") || page.filter !== live.filter) return;
  const rows = page.chats.map(meta => {
    const pin = live.pinned.find(chat => chat.id === meta.id);
    const status = pin?.status || (meta.status === "仅收件" ? "仅收件" : "可查看");
    return updateLiveChat({...meta, watched: Boolean(pin), status, feedKey: query.toString()});
  });
  if (append) live.extraFeed = [...live.extraFeed, ...rows];
  else live.firstPage = rows;
  if (append || !live.extraFeed.length) live.feedCursor = page.next_cursor;
  live.feedRows = [...new Map([...live.firstPage, ...live.extraFeed].map(chat => [chat.id, chat])).values()];
  if (!append) live.feedObservedAt = page.observed_at;
  live.feedError = false;
  if (!append && page.source === "inbox" && !page.box) updateFeedBoxes(page.box_ids || []);
}

function updateFeedBoxes(boxes) {
  live.feedBoxes = [];
  const select = byId("feed-source");
  const value = select.value;
  const options = [["inbox", "收件箱"], ["done", "已完成"]];
  if (select.options.length !== options.length) {
    select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
  }
  select.value = options.some(([id]) => id === value) ? value : "inbox";
}

async function loadFeed(append = false, force = false) {
  // A source or type change during a load runs once that load finishes.
  if (live.feedBusy && !append) live.feedReload = true;
  if (!live.online || live.feedBusy || (append && !live.feedCursor)) return;
  if (!force && !append && Date.now() - live.feedChecked < 15000) return;
  live.feedBusy = true;
  renderFeedNavigation();
  try {
    const query = feedQuery();
    if (append) query.set("cursor", JSON.stringify(live.feedCursor));
    const page = await dashboardRequest("/api/chats?" + query);
    if (!live.online) return;
    const previousRead = selected?.read_position;
    applyFeedPage(page, append);
    if (view === "chat" && selected?.read_position !== previousRead) renderConversation();
    live.feedChecked = Date.now();
  } catch {
    live.feedError = true;
    live.feedChecked = Date.now();
    if (append) showToast("读取下一页失败，可以再试一次");
  } finally {
    live.feedBusy = false;
    renderCounts();
    renderFeedNavigation();
    renderList();
    if (live.feedReload) {
      live.feedReload = false;
      loadFeed(false, true);
    }
  }
}

async function togglePin(owner = selected) {
  if (!owner || live?.pinBusy || (live && !live.online)) return;
  const pinned = !owner.watched;
  if (!live) {
    owner.watched = pinned;
    owner.status = pinned ? "监听中" : "可查看";
    renderCounts();
    renderList();
    renderConversation();
    return;
  }
  live.pinBusy = true;
  live.pinVersion++;
  renderConversation();
  try {
    const result = await dashboardRequest("/api/pin", {chat: owner.id, pinned});
    owner.watched = result.pinned;
    owner.status = result.pinned ? "等待监听" : (live.account ? "仅收件" : "可查看");
    live.pinned = live.pinned.filter(chat => chat.id !== owner.id);
    if (result.pinned) live.pinned.push(owner);
    showToast(result.pinned ? "已 Pin 到重点监控" : "已取消 Pin");
  } catch {
    showToast("Pin 状态未确认，刷新后可查看");
  } finally {
    live.pinBusy = false;
    live.pinVersion++;
    renderCounts();
    renderList();
    renderConversation();
  }
}

// 免打扰只改看板里的归类，不改网页的提醒设置
async function toggleMute(chat) {
  if (!chat) return;
  const muted = !chat.muted;
  if (!live) {
    chat.muted = muted;
  } else {
    if (!live.online) return;
    try {
      updateLiveChat(await dashboardRequest("/api/mute", {chat: chat.id, muted}));
    } catch {
      showToast("免打扰没有改成，可以再试一次");
      return;
    }
  }
  showToast(muted ? "已移到免打扰" : "已移出免打扰");
  renderList();
  if (selected === chat) renderConversation();
}

// 会话行菜单和对话标题栏共用这个手动入口。
async function toggleRead(chat) {
  if (!chat || chat.markingRead) return;
  const read = hasUnread(chat);
  if (!live) {
    chat.unread = read ? 0 : 1;
  } else {
    if (!live.online || (live.readMode === "manual" && !read)) return;
    chat.markingRead = true;
    try {
      const view = await dashboardRequest("/api/read", {chat: chat.id, read});
      // The server's answer replaces any read position the page remembered.
      Object.assign(chat, {read_at: 0, seen_position: null});
      updateLiveChat(view);
    } catch {
      showToast(read ? "标为已读没有成功" : "标为未读没有成功");
      return;
    } finally {
      chat.markingRead = false;
    }
  }
  showToast(read ? "已标为已读" : "已标为未读");
  renderList();
  if (selected === chat) renderConversation();
}

function syncComposer() {
  const pending = live.pending.get(selected?.id);
  const box = byId("reply-text");
  const send = byId("send");
  const quoting = live.replyTo && live.replyTo.chat === selected?.id;
  const canSend = selected && live.online && (["普通群", "私聊", "机器人"].includes(selected.kind)
    || (selected.kind === "话题群" && quoting && live.replyTo.thread));
  box.disabled = !canSend;
  box.readOnly = Boolean(pending);
  send.textContent = pending?.busy ? "等待确认" : pending ? "查回执" : "发送";
  send.disabled = !canSend || pending?.busy || !box.value.trim();
  byId("composer-note").textContent = pending
    ? "沿用这条消息的请求 ID 查回执"
    : canSend ? "以当前飞书账号发送"
    : live.online && selected?.kind === "话题群" ? "话题群里在消息上点「回复」，在该话题下回复" : "连接后可向普通群或私聊发送";
}

function historyContiguous(existing, incoming) {
  if (!existing.length || !incoming.length) return false;
  const knownIds = new Set(existing.map(message => message.id));
  if (incoming.some(message => knownIds.has(message.id))) return true;
  let maxExisting = null;
  for (const message of existing) {
    if (Number.isInteger(message.position) && (maxExisting === null || message.position > maxExisting)) maxExisting = message.position;
  }
  let minIncoming = null;
  for (const message of incoming) {
    if (Number.isInteger(message.position) && (minIncoming === null || message.position < minIncoming)) minIncoming = message.position;
  }
  return maxExisting !== null && minIncoming !== null && minIncoming <= maxExisting + 1;
}

function applyHistory(chat, result, {older = false} = {}) {
  if (older) {
    chat.older = [...result.messages, ...(chat.older || [])];
    chat.olderLoaded = true;
    chat.olderGaps ||= result.has_gaps;
    if (result.topics) chat.topics = [...(chat.topics || []), ...result.topics];
    chat.nextBefore = result.next_before;
  } else {
    const previous = chat.messages || [];
    const topicMode = (result.history_mode || chat.history_mode) === "threads";
    const contiguous = !topicMode && historyContiguous(previous, result.messages);
    if (contiguous) {
      // Keep previously loaded contiguous messages so live updates never drop a gap between older and latest.
      chat.older = previous;
      if (!chat.nextBefore || (result.next_before && result.next_before < chat.nextBefore)) chat.nextBefore = result.next_before;
    } else if (!topicMode) {
      // Disjoint jump (e.g. after sleep or burst > 1 page): reset instead of stitching a silent time gap.
      chat.older = [];
      chat.olderLoaded = false;
      chat.olderGaps = false;
      chat.nextBefore = result.next_before;
    } else if (!chat.olderLoaded) {
      chat.nextBefore = result.next_before;
    }
    chat.latest = result.messages;
    chat.hasGaps = result.has_gaps;
    chat.loaded = true;
    chat.history_mode = result.history_mode || chat.history_mode;
    if (!chat.olderLoaded) chat.topics = result.topics || null;
    chat.observed_at = result.observed_at || chat.observed_at;
    if (live.readMode !== "manual" && result.read_state) Object.assign(chat, {dot: false}, result.read_state);
  }
  const byMessageId = new Map([...(chat.older || []), ...(chat.latest || [])].map(message => [message.id, message]));
  chat.messages = [...byMessageId.values()].sort((a, b) => (a.time || 0) - (b.time || 0)
    || (Number.isInteger(a.position) && Number.isInteger(b.position) ? a.position - b.position : 0));
}

// 打开会话先显示本机缓存的首屏，后台核对后经事件流更新
async function loadHistory(chat, {opened = false, older = false} = {}) {
  if (!chat || !live.online) return;
  if (opened) chat.openRequested = true;
  if (chat.loading || (older && !chat.nextBefore)) return;
  const opening = Boolean(chat.openRequested && !older);
  chat.opening = opening;
  if (opening) chat.openRequested = false;
  chat.loading = true;
  chat.loadingOlder = older;
  chat.loadError = null;
  if (selected === chat) renderConversation();
  let prepended = false;
  try {
    const path = "/api/messages/" + encodeURIComponent(chat.id);
    const result = opening ? await dashboardRequest("/api/open", {chat: chat.id})
      : await dashboardRequest(older ? path + "?before=" + chat.nextBefore : path);
    applyHistory(chat, result, {older});
    chat.syncing = Boolean(result.cached);
    prepended = older && result.messages.length > 0;
  } catch {
    if (older) showToast("更早消息读取失败，可以再试一次");
    else {
      chat.loadError = "最近消息读取失败，可点刷新重试";
      chat.loaded = false;
    }
  } finally {
    chat.loading = false;
    chat.opening = false;
    chat.loadingOlder = false;
    renderList();
    if (selected === chat && view === "chat") renderConversation(prepended);
    if (chat.openRequested) loadHistory(chat);
  }
}

function renderLiveRuntime() {
  const gaps = live.gaps || [];
  byId("gap-count").textContent = gaps.length;
  byId("gap-flag").textContent = gaps.length;
  byId("gap-flag").hidden = !gaps.length;
  const gapItems = gaps.map(gap => {
    const row = element("div", "gap-item");
    const chat = live.models.get(gap.chat);
    const group = element("div", "");
    const local = live.session.backend === "local-db";
    const details = local
      ? {push_dropped: "本地监听暂时中断，后台发起消息核对", threads: "后台重试读取讨论列表",
         messages: "后台重试读取历史消息", access_denied: "数据源当时拒绝读取这段历史"}
      : {push_dropped: "推送暂时中断，后台发起消息核对", threads: "后台重试读取讨论列表",
         messages: "后台重试读取历史消息", access_denied: "网页当时拒绝读取这段历史"};
    group.append(element("strong", "", chat?.name || (gap.chat ? "会话 " + gap.chat.slice(-4) : "推送监听")),
      element("p", "", timeAt(gap.received) + " · " + (gap.count || 1) + " 次 · " + (details[gap.reason] || "后台当时发起了读取重试")));
    row.append(group);
    if (chat) {
      const button = element("button", "", "打开会话");
      button.type = "button";
      button.onclick = () => {
        setScope(false);
        selectChat(chat, true);
        setView("chat");
      };
      row.append(button);
    }
    return row;
  });
  if (gapItems.length) byId("gap-content").replaceChildren(...gapItems);
  else byId("gap-content").replaceChildren(element("p", "empty", "最近没有读取重试"));
  const latest = live.receipts[0];
  byId("callback-time").textContent = latest ? "最后一次收到回调 " + preciseTime(latest.received) : "";
  const rows = live.receipts.slice(0, 9).map(event => {
    const row = element("tr");
    const chat = live.models.get(event.chat) || {
      name: event.name, color: "ocean", icon: event.name[0],
    };
    const who = element("td", "");
    const header = element("span", "who-cell");
    header.append(avatar(chat, "xs"), chat.name);
    who.append(header);
    const timing = element("td", "r");
    timing.append(latencyButton(chat, {...event.message, receipt: event}, ""));
    row.append(who, element("td", "", event.message.author), element("td", "num", preciseTime(event.received)),
      timing, element("td", "r ok-cell", "已入库"));
    return row;
  });
  if (!rows.length) {
    const row = element("tr", "");
    const empty = element("td", "empty", "等待监听回调");
    empty.colSpan = 5;
    row.append(empty);
    rows.push(row);
  }
  byId("deliveries").replaceChildren(...rows);
}

function applySnapshot(snapshot) {
  const session = snapshot.session || {};
  live.session = session;
  live.online = Boolean(session.online);
  live.account = snapshot.scope_label === "全账号";
  live.readMode = snapshot.read_mode || "manual";
  if (!live.pinBusy) {
    live.pinned = (snapshot.chats || []).map(updateLiveChat).filter(chat => chat.watched);
  }
  live.receipts = snapshot.receipts || [];
  live.gaps = snapshot.gaps || [];
  numberReceived = snapshot.received || 0;
  byId("scope-label").textContent = snapshot.scope_label || "—";
  byId("login-checked").textContent = timeAt(session.browser_checked_at || session.checked_at);
  byId("login-reconnected").textContent = timeAt(session.browser_reconnected_at || session.reconnected_at);
  byId("login-banner").hidden = !session.login_required;
  renderBackendCopy();
  renderLiveStatus();
}

function renderLiveStatus() {
  const label = live.session.login_required ? "需要登录" : live.online ? (live.eventsOnline ? "本机运行" : "重新连接中")
    : "连接待确认";
  byId("connection").classList.toggle("connected", live.online && live.eventsOnline);
  byId("mode-label").textContent = label;
  const local = live.session.backend === "local-db";
  byId("login-status").classList.toggle("offline", !live.online);
  byId("login-status").textContent = live.session.login_required ? "需要登录"
    : local ? (live.online ? "本地 DB 就绪" : "本地 DB 待校验")
    : live.online ? "会话有效" : "待校验";
  renderCounts();
  renderFeedNavigation();
  renderList();
  renderStats();
  if (view === "runtime") {
    renderLiveRuntime();
    renderMetrics();
    renderMemory();
  }
  syncComposer();
  byId("pin-toggle").disabled = !live.online || live.pinBusy;
}

function rememberSelection(chat) {
  try {
    if (chat?.id) sessionStorage.setItem("persona.selected", chat.id);
  } catch {
    // Storage may be unavailable in a private window.
  }
}

async function bootstrapLive() {
  if (live.bootstrapping) return;
  live.bootstrapping = true;
  try {
    const query = feedQuery();
    let saved = null;
    try {
      saved = sessionStorage.getItem("persona.selected");
    } catch {
      saved = null;
    }
    if (selected?.id || saved) query.set("chat", selected?.id || saved);
    const result = await dashboardRequest("/api/bootstrap?" + query);
    applySnapshot(result);
    if (result.feed) applyFeedPage(result.feed);
    const chosen = result.selected_chat_id && (live.models.get(result.selected_chat_id)
      || updateLiveChat({id: result.selected_chat_id, name: "会话 " + result.selected_chat_id.slice(-4), kind: "会话", icon: "会",
                         color: "ocean", status: "可查看", messages: []}));
    if (chosen && result.history?.chat === chosen.id && !chosen.loaded) {
      applyHistory(chosen, result.history);
      chosen.syncing = true;
    }
    if (chosen && selected?.id !== chosen.id) {
      selected = chosen;
      byId("reply-text").value = live.pending.get(chosen.id)?.text || "";
    }
    renderLiveStatus();
    if (view === "chat") renderConversation();
    connectEvents(result.event_cursor);
    if (!Object.keys(emojiCatalog.emojis).length) loadEmojis();
  } catch {
    live.online = false;
    live.session = {...live.session, online: false};
    renderLiveStatus();
    setTimeout(bootstrapLive, 3000);
  } finally {
    live.bootstrapping = false;
  }
}

function connectEvents(cursor) {
  live.events?.close();
  const query = new URLSearchParams({token: liveToken, after: cursor || ""});
  const events = new EventSource("/api/events?" + query);
  live.events = events;
  const handle = (name, apply) => events.addEventListener(name, message => {
    if (live.events !== events) return;
    try {
      apply(JSON.parse(message.data));
    } catch {
      // A malformed event is skipped. The next bootstrap restores the full state.
    }
  });
  events.onopen = () => {
    live.eventsOnline = true;
    renderLiveStatus();
    if (view === "ama") loadAmaRuns();
  };
  events.onerror = () => {
    live.eventsOnline = false;
    renderLiveStatus();
    // The browser stops retrying after an error status, for example when the dashboard restarted.
    if (events.readyState === EventSource.CLOSED && live.events === events) {
      live.events = null;
      setTimeout(bootstrapLive, 2000);
    }
  };
  handle("reset", () => {
    events.close();
    live.events = null;
    analysisHistory = newAnalysisHistory();
    analysisWorkspace.graph = newGraphState();
    bootstrapLive();
  });
  // 状态每隔几秒就来一次；只有在线状态或当前会话的状态变了才重画会话
  const conversationState = () => JSON.stringify([live.online, selected?.status, selected?.watched, selected?.unread,
    selected?.read_position, selected?.messages.length]);
  handle("status", snapshot => {
    const before = conversationState();
    const online = live.online;
    applySnapshot(snapshot);
    if (view === "chat" && conversationState() !== before) renderConversation();
    if (view === "analysis" && online !== live.online) renderAnalyses();
  });
  handle("chats", payload => {
    let changedAnalysisChat = false;
    for (const row of payload.chats || []) {
      const chat = live.models.get(row.id);
      if (chat && !row.read_at) Object.assign(chat, {read_at: 0, seen_position: null});
      updateLiveChat(row);
      const item = analysisHistory.summaries.get(row.id);
      if (item && ["name", "kind", "avatar"].some(key => row[key] !== item.chat[key])) {
        item.chat = row;
        changedAnalysisChat = true;
      }
    }
    renderCounts();
    renderList();
    if (view === "chat" && (payload.chats || []).some(row => row.id === selected?.id)) renderConversation();
    if (view === "analysis" && changedAnalysisChat) renderAnalyses();
  });
  handle("feed", page => {
    const before = conversationState();
    applyFeedPage(page);
    if (view === "chat" && conversationState() !== before) renderConversation();
    renderCounts();
    renderFeedNavigation();
    renderList();
  });
  handle("emojis", applyEmojis);
  handle("ama", loadAmaRuns);
  handle("analysis", record => {
    rememberAnalysis(record);
    if (view === "runtime") loadAgentPanel();
  });
  handle("queue", () => {
    if (view === "analysis" || analysisHistory.rosterLoaded) refreshAnalysisQueue();
    if (view === "runtime") loadAgentPanel();
  });
  handle("backfill", applyBackfillJob);
  handle("analyses-cleared", ({chat}) => forgetAnalyses(chat));
  handle("analysis-deleted", ({id, chat}) => forgetOneAnalysis(id, chat));
  handle("history", result => {
    const chat = live.models.get(result.chat);
    if (!chat) return;
    const known = new Set(chat.messages.map(message => message.id));
    applyHistory(chat, result);
    chat.syncing = false;
    const fresh = result.messages.filter(message => !known.has(message.id) && message.direction === "received");
    if (fresh.length && known.size) arrivedId = fresh.at(-1).id;
    renderList();
    if (selected === chat && view === "chat") renderConversation();
  });
  if (view === "analysis" || analysisHistory.rosterLoaded) {
    loadAnalysisRoster(true);
    if (view === "analysis" && analysisWorkspace.chat) {
      if (analysisWorkspace.tab === "topics") loadAnalyses(analysisWorkspace.chat, true);
      else loadAnalysisGraph();
      if (byId("analysis-search").value.trim()) searchAnalysisRoster();
    }
  }
}

async function sendLive(text) {
  const owner = selected;
  if (!owner || !live.online) return;
  let pending = live.pending.get(owner.id);
  if (pending?.busy) return;
  if (!pending) {
    const quote = live.replyTo?.chat === owner.id ? live.replyTo : null;
    pending = {text, request_id: "dashboard-" + crypto.randomUUID(), to: quote?.id || null, thread: quote?.thread || null};
    live.pending.set(owner.id, pending);
  }
  pending.busy = true;
  syncComposer();
  try {
    const result = await dashboardRequest("/api/send", {
      chat: owner.id, text: pending.text, request_id: pending.request_id,
      ...(pending.to ? {to: pending.to, thread: pending.thread} : {}),
    });
    if (result.status === "read_back_verified") {
      live.pending.delete(owner.id);
      if (live.replyTo?.chat === owner.id) live.replyTo = null;
      renderReplyQuote();
      if (selected === owner) byId("reply-text").value = "";
      loadHistory(owner);
    } else if (result.status !== "accepted") {
      showToast(result.reason === "receipt_timeout" ? "5 秒内未确认发送结果，可查回执，请勿重复发送" : "回执待确认，可以继续回查");
    }
  } catch {
    showToast("发送结果待核对，请用这条消息查回执");
  } finally {
    pending.busy = false;
    syncComposer();
  }
}

bindAma();
bindAuto();
for (const name of VIEWS) byId(name + "-tab")?.addEventListener("click", () => setView(name));
window.addEventListener("hashchange", syncViewFromHash);
byId("analysis-more").addEventListener("click", () => loadAnalyses());
byId("analysis-roster-retry").addEventListener("click", () => {
  if (analysisHistory.rosterFailed) loadAnalysisRoster(true);
  searchAnalysisRoster();
});
byId("analysis-clear").addEventListener("click", () => setAnalysisClearMenu(byId("analysis-clear-options").hidden));
byId("analysis-clear-chat").addEventListener("click", () => clearAnalyses(analysisWorkspace.chat));
byId("analysis-clear-all").addEventListener("click", () => clearAnalyses());
document.addEventListener("click", event => {
  if (!byId("analysis-clear-wrap").contains(event.target)) setAnalysisClearMenu(false);
});
byId("analysis-search").addEventListener("input", () => {
  clearTimeout(analysisSearchTimer);
  analysisHistory.search = {query: "", matches: null, failed: false};
  renderAnalyses();
  if (live) analysisSearchTimer = setTimeout(searchAnalysisRoster, 180);
});
byId("analysis-filters").addEventListener("click", event => {
  const filter = event.target.closest("button")?.dataset.analysisFilter;
  if (!filter) return;
  analysisFilter = filter;
  renderAnalyses();
});
byId("analysis-share-chat").addEventListener("click", () => {
  if (analysisWorkspace.chat) openShareToAgent({kind: "chat", chatId: analysisWorkspace.chat});
});
byId("share-agent-presets").addEventListener("click", event => {
  const preset = event.target.closest("button[data-share-preset]")?.dataset.sharePreset;
  if (!preset || !SHARE_AGENT_PRESETS[preset]) return;
  shareAgentState.preset = preset;
  shareAgentState.edited = false;
  renderShareAgentModal();
});
byId("share-agent-text").addEventListener("input", () => {
  shareAgentState.edited = true;
  updateShareAgentMeta();
});
byId("share-agent-reset").addEventListener("click", () => {
  shareAgentState.edited = false;
  renderShareAgentModal();
});
byId("share-agent-copy").addEventListener("click", copyShareAgentText);
byId("share-agent-dialog").addEventListener("click", event => {
  if (event.target === byId("share-agent-dialog")) byId("share-agent-dialog").close();
});
byId("analysis-open-chat").addEventListener("click", () => openAnalysisChat({chat: analysisWorkspace.chat}));
byId("analysis-run-chat").addEventListener("click", () => analyzeChat(analysisChat({chat: analysisWorkspace.chat})));
byId("analysis-flush-chat").addEventListener("click", () => flushAnalysisQueue(analysisWorkspace.chat));
byId("analysis-merge-chat").addEventListener("click", () => mergeChatAnalyses(analysisWorkspace.chat));
byId("analysis-backfill-chat").addEventListener("click", () => {
  backfillPanelOpen = !backfillPanelOpen;
  renderBackfillPanel(analysisWorkspace.chat);
});
byId("backfill-presets").addEventListener("click", event => {
  const preset = event.target.closest("button")?.dataset.preset;
  if (!preset) return;
  backfillPreset = preset;
  renderBackfillPanel(analysisWorkspace.chat);
});
byId("backfill-submit").addEventListener("click", () => startBackfillForChat(analysisWorkspace.chat));
byId("backfill-cancel").addEventListener("click", () => {
  backfillPanelOpen = false;
  renderBackfillPanel(analysisWorkspace.chat);
});
byId("analysis-date-pills").addEventListener("click", event => {
  const day = event.target.closest("button")?.dataset.analysisDate;
  if (day) setAnalysisDate(day);
});
byId("analysis-day-input").addEventListener("change", event => {
  setAnalysisDate(event.target.value || "all");
});
byId("analysis-day-prev").addEventListener("click", () => {
  const base = analysisDate === "all" ? localIsoDate(0) : analysisDate;
  setAnalysisDate(shiftIsoDate(base, -1));
});
byId("analysis-day-next").addEventListener("click", () => {
  if (analysisDate === "all") return;
  const next = shiftIsoDate(analysisDate, 1);
  if (next <= localIsoDate(0)) setAnalysisDate(next);
});
byId("analysis-subviews").addEventListener("click", event => {
  const view = event.target.closest("[data-analysis-view]")?.dataset.analysisView;
  if (!view) return;
  analysisWorkspace.tab = view;
  renderAnalyses();
});
byId("analysis-graph-ranges").addEventListener("click", event => {
  const range = event.target.closest("[data-range]")?.dataset.range;
  if (range) changeAnalysisGraph(range, analysisWorkspace.graph.date);
});
for (const [button, direction] of [["analysis-date-prev", "earlier"], ["analysis-date-next", "later"]]) {
  byId(button).addEventListener("click", () => {
    const state = analysisWorkspace.graph;
    const date = graphNeighbors(state.data)[direction];
    if (date) changeAnalysisGraph(state.range, date);
  });
}
byId("analysis-graph-overlap").addEventListener("change", event => analysisWorkspace.graph.renderer?.setOverlap(event.target.checked));
byId("analysis-graph-limit").addEventListener("change", () => renderAnalysisGraph(analysisWorkspace.chat));
byId("analysis-graph-hide-casual").addEventListener("change", () => renderAnalysisGraph(analysisWorkspace.chat));
byId("analysis-graph-export-png").addEventListener("click", () => exportAnalysisGraph("png"));
byId("analysis-graph-export-svg").addEventListener("click", () => exportAnalysisGraph("svg"));
byId("analysis-graph-export").addEventListener("click", () => exportAnalysisGraph("html"));
byId("analysis-graph-retry").addEventListener("click", () => loadAnalysisGraph());
byId("settings-form").addEventListener("submit", saveSettings);
byId("settings-form").addEventListener("input", event => {
  const field = event.target.id.replace(/^setting-/, "");
  if (!settings.saved || ["provider", "duration-unit", "settings-model-choice"].includes(field)) return;
  if (field === "debounce_seconds") settings.duration = event.target.valueAsNumber * settingsDurationFactor();
  if (field === "prompt") settings.resetPrompt = false;
  if (PROVIDER_FIELDS.includes(field)) rememberSettingsProvider();
  updateSettingsState(true);
});
setting("provider").addEventListener("change", () => {
  renderSettingsProvider();
  loadSettingsModels();
  updateSettingsState(true);
});
setting("duration-unit").addEventListener("change", renderSettingsDuration);
byId("settings-model-choice").addEventListener("change", event => {
  const name = setting("provider").value;
  const model = event.target.value;
  if (model) {
    setting("model").value = model;
    settings.custom.delete(name);
  } else {
    settings.custom.add(name);
  }
  rememberSettingsProvider();
  renderSettingsModels();
  updateSettingsState(true);
  if (!model) setting("model").focus();
});
byId("settings-refresh-models").addEventListener("click", () => loadSettingsModels(true));
byId("settings-reload").addEventListener("click", loadSettings);
byId("settings-prompt-reset").addEventListener("click", () => {
  setting("prompt").value = settings.saved.default_prompt;
  settings.resetPrompt = true;
  updateSettingsState(true);
});
byId("settings-try").addEventListener("click", trySettings);
byId("back").addEventListener("click", () => {
  byId("chat-view").classList.remove("show-thread");
  renderList();
});
byId("open-gap").addEventListener("click", () => {
  selectChat(chats.find(chat => chat.id === "feedback"), true);
  setView("chat");
});
byId("search").addEventListener("input", renderList);
byId("scope-watch").addEventListener("click", () => setScope(true));
byId("scope-all").addEventListener("click", () => setScope(false));
byId("pin-toggle").addEventListener("click", () => togglePin());
byId("read-toggle").addEventListener("click", () => toggleRead(selected));
byId("mute-toggle").addEventListener("click", () => toggleMute(selected));
byId("analyze-toggle").addEventListener("click", () => analyzeChat(selected, true));
byId("backfill-toggle").addEventListener("click", () => openBackfillForChat(selected));
byId("reply-cancel").addEventListener("click", () => {
  live.replyTo = null;
  renderReplyQuote();
  syncComposer();
});
byId("stats").addEventListener("click", event => {
  if (event.target.closest(".stat")) setView("runtime");
});
byId("feed-source").addEventListener("change", () => {
  live.firstPage = [];
  live.extraFeed = [];
  live.feedRows = [];
  live.feedCursor = null;
  loadFeed(false, true);
});
byId("feed-more").addEventListener("click", () => loadFeed(true));
byId("feed-kinds").addEventListener("click", event => {
  const kind = event.target.closest("button")?.dataset.kind;
  if (!kind || !live || kind === live.filter) return;
  live.filter = kind;
  live.firstPage = [];
  live.extraFeed = [];
  live.feedRows = [];
  live.feedCursor = null;
  live.feedObservedAt = null;
  renderFeedNavigation();
  renderList();
  loadFeed(false, true);
});
byId("filter-new").addEventListener("click", event => {
  unreadOnly = !unreadOnly;
  event.currentTarget.setAttribute("aria-pressed", String(unreadOnly));
  renderList();
});
byId("range").addEventListener("change", () => {
  renderMetrics();
  if (view === "chat") renderConversation();
  else if (view === "runtime") renderRuntime();
});
byId("simulate").addEventListener("click", () => {
  if (live) {
    bootstrapLive();
    return;
  }
  const text = samples[simulations % samples.length];
  const latency = [76, 88, 63, 101][simulations % 4];
  simulations++;
  numberReceived++;
  now = Math.max(now + 14000, selected.messages.at(-1).time + 1000);
  recent.push(latency);
  const message = incoming(selected.kind === "私聊" ? selected.name : "林溪", text, 0, latency, "ocean");
  message.time = now;
  selected.messages.push(message);
  selected.unread++;
  arrivedId = message.id;
  renderList();
  if (view === "chat") renderConversation();
  else if (view === "runtime") renderRuntime();
  renderMetrics();
  showToast("已添加演示来信");
});
byId("reply-text").addEventListener("input", event => {
  if (live) syncComposer();
  else byId("send").disabled = !event.target.value.trim();
  event.target.style.height = "auto";
  event.target.style.height = event.target.scrollHeight + "px";
});
const sendKey = byId("send-key");
try {
  if (localStorage.getItem("persona.sendKey") === "enter") sendKey.value = "enter";
} catch { /* Keep the default when browser storage is unavailable. */ }
sendKey.addEventListener("change", () => {
  try { localStorage.setItem("persona.sendKey", sendKey.value); } catch { /* This tab only. */ }
  byId("reply-text").focus();
});
byId("reply-text").addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey) return;
  if ((event.metaKey || event.ctrlKey) !== (sendKey.value === "ctrl")) return;
  event.preventDefault();
  if (!event.repeat && !byId("send").disabled) byId("composer").requestSubmit();
});
byId("composer").addEventListener("submit", event => {
  event.preventDefault();
  const box = byId("reply-text");
  const text = box.value.trim();
  if (!text || byId("send").disabled) return;
  if (live) {
    sendLive(text);
    return;
  }
  const time = Math.max(now, selected.messages.at(-1).time) + 1000;
  selected.messages.push({author: "我", text, time, direction: "sent", simulated: true});
  selected.unread = 0;
  box.value = "";
  box.style.height = "";
  byId("send").disabled = true;
  renderList();
  renderConversation();
  showToast("已在原型中添加回复");
});
byId("event-dialog").addEventListener("click", event => {
  if (event.target === byId("event-dialog")) byId("event-dialog").close();
});
byId("forward-dialog").addEventListener("click", event => {
  if (event.target === event.currentTarget) event.currentTarget.close();
});

renderCounts();
renderList();
renderConversation();
renderMemory();
if (live) {
  byId("mode-label").textContent = "连接中";
  byId("simulate").textContent = "刷新";
  byId("latency-caption").textContent = "P95 · 回调到看板入库";
  byId("latency-chart").setAttribute("aria-label", "每条消息从回调进入看板到入库的耗时，虚线为 P95");
  byId("receipt-time-title").textContent = "看板收到";
  byId("callback-duration").hidden = true;
  byId("login-checked").textContent = "—";
  byId("login-reconnected").textContent = "—";
  byId("login-status").textContent = "校验中";
  byId("gap-content").classList.remove("gap-item");
  byId("reply-text").placeholder = "写一条消息…";
  byId("reply-text").setAttribute("aria-label", "写消息");
  byId("send").textContent = "发送";
  byId("search").placeholder = "筛选已加载会话";
  setScope(false);
  syncComposer();
  renderLiveRuntime();
  bootstrapLive();
}
syncViewFromHash();
renderMetrics();
new ResizeObserver(renderMetrics).observe(byId("latency-chart"));

/* ==================== Apple 悬浮玻璃岛全量交互控制层 ==================== */
(() => {
  // 1. 随系统明/暗双主题控制 (默认跟随系统)
  const mq = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)");
  let themePref = "system";
  try {
    const saved = localStorage.getItem("persona.theme");
    if (saved === "light" || saved === "dark" || saved === "system") themePref = saved;
  } catch {}

  function applyTheme() {
    const resolved = themePref === "system" ? (mq && mq.matches ? "dark" : "light") : themePref;
    document.body.setAttribute("data-mode", resolved);
    byId("theme-toggle-icon").textContent = resolved === "dark" ? "☾" : "☀";
    byId("theme-toggle-label").textContent = resolved === "dark" ? "深色" : "浅色";
    for (const btn of byId("prefs-theme-group").querySelectorAll("button[data-theme-pref]")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.themePref === themePref));
    }
    if (typeof renderMetrics === "function" && view === "runtime") renderMetrics();
  }
  function setThemePref(next) {
    themePref = next;
    try { localStorage.setItem("persona.theme", next); } catch {}
    applyTheme();
  }
  if (mq && mq.addEventListener) mq.addEventListener("change", applyTheme);
  byId("theme-toggle-btn").addEventListener("click", () => {
    const cur = document.body.getAttribute("data-mode");
    setThemePref(cur === "dark" ? "light" : "dark");
  });
  byId("prefs-theme-group").addEventListener("click", e => {
    const pref = e.target.closest("button[data-theme-pref]")?.dataset.themePref;
    if (pref) setThemePref(pref);
  });
  applyTheme();

  // 2. 左上角 Persona 产品 / IM 通道切换器 (飞书 / 微信 / 全渠道融合)
  const channelLabels = {
    lark: { tag: "飞书 Lark ▾", name: "飞书 Lark", roster: "消息空间" },
    wechat: { tag: "微信 WeChat ▾", name: "微信 WeChat", roster: "微信会话" },
    all: { tag: "全渠道 · 融合 ▾", name: "全渠道融合", roster: "全渠道消息" },
  };
  let activeChannel = "lark";
  const chBtn = byId("channel-switcher-btn");
  const chPop = byId("channel-popover");

  function switchChannel(ch) {
    activeChannel = channelLabels[ch] ? ch : "lark";
    const meta = channelLabels[activeChannel];
    document.body.setAttribute("data-channel", activeChannel);
    byId("brand-channel-tag").innerHTML = `<span class="ch-dot"></span>${meta.tag}`;
    byId("roster-heading").textContent = meta.roster;
    byId("ctx-channel-name").textContent = meta.name;
    byId("autopilot-channel-tag").textContent = "生效通道：" + meta.name;
    byId("wechat-channel-panel").hidden = activeChannel !== "wechat";
    for (const opt of chPop.querySelectorAll("[data-channel-option]")) {
      opt.classList.toggle("active", opt.dataset.channelOption === activeChannel);
    }
    chPop.classList.remove("open");
    chBtn.setAttribute("aria-expanded", "false");
    showToast("当前通道：" + meta.name);
  }
  chBtn.addEventListener("click", e => {
    e.stopPropagation();
    const open = !chPop.classList.contains("open");
    chPop.classList.toggle("open", open);
    chBtn.setAttribute("aria-expanded", String(open));
  });
  chPop.addEventListener("click", e => {
    const ch = e.target.closest("[data-channel-option]")?.dataset.channelOption;
    if (ch) switchChannel(ch);
  });
  document.addEventListener("click", e => {
    if (!e.target.closest(".channel-anchor")) {
      chPop.classList.remove("open");
      chBtn.setAttribute("aria-expanded", "false");
    }
  });
  byId("wechat-back-lark").addEventListener("click", () => switchChannel("lark"));
  byId("wechat-try-unified").addEventListener("click", () => switchChannel("all"));

  // 3. 消息空间：左右岛独立丝滑收起 & 专注模式
  let leftCollapsed = false;
  let rightCollapsed = false;
  try {
    leftCollapsed = localStorage.getItem("persona.leftCollapsed") === "1";
    rightCollapsed = localStorage.getItem("persona.rightCollapsed") === "1";
  } catch {}

  function syncSideIslands() {
    byId("left-island-shell").classList.toggle("collapsed", leftCollapsed);
    byId("right-island-shell").classList.toggle("collapsed", rightCollapsed);
    byId("reveal-left-btn").classList.toggle("visible", leftCollapsed);
    byId("reveal-right-btn").classList.toggle("visible", rightCollapsed);
    const zen = leftCollapsed && rightCollapsed;
    byId("chat-view").classList.toggle("zen-mode", zen);
    byId("chat-zen-btn").textContent = zen ? "退出专注" : "专注模式";
    try {
      localStorage.setItem("persona.leftCollapsed", leftCollapsed ? "1" : "0");
      localStorage.setItem("persona.rightCollapsed", rightCollapsed ? "1" : "0");
    } catch {}
  }
  function toggleSide(which) {
    if (which === "left") leftCollapsed = !leftCollapsed;
    if (which === "right") rightCollapsed = !rightCollapsed;
    syncSideIslands();
  }
  function toggleZen() {
    const enter = !(leftCollapsed && rightCollapsed);
    leftCollapsed = enter;
    rightCollapsed = enter;
    syncSideIslands();
    showToast(enter ? "已进入专注阅读模式" : "已恢复三岛布局");
  }
  byId("collapse-left-btn").addEventListener("click", () => toggleSide("left"));
  byId("reveal-left-btn").addEventListener("click", () => toggleSide("left"));
  byId("collapse-right-btn").addEventListener("click", () => toggleSide("right"));
  byId("reveal-right-btn").addEventListener("click", () => toggleSide("right"));
  byId("chat-zen-btn").addEventListener("click", toggleZen);
  syncSideIslands();

  // 4. 右岛「本会话 AI 脉络」实时数据联动（展示时段 + 需回复直出 + 原地手风琴展开话题，默认收起且互斥）
  const ctxLoadedChats = new Set();
  let ctxOpenTopicChat = null;
  let ctxOpenTopicKey = null;
  window.syncContextIsland = function syncContextIsland() {
    const badge = byId("ctx-analysis-badge");
    const periodSub = byId("ctx-period-sub");
    const actionAlert = byId("ctx-action-alert");
    const summary = byId("ctx-analysis-summary");
    const topicsEl = byId("ctx-analysis-topics");
    const runBtn = byId("ctx-run-analyze");
    if (!badge || !summary) return;
    if (!selected) {
      ctxOpenTopicChat = null;
      ctxOpenTopicKey = null;
      badge.className = "tag";
      badge.textContent = "未选择";
      if (periodSub) periodSub.textContent = "从左侧选择一个会话";
      if (actionAlert) { actionAlert.hidden = true; actionAlert.replaceChildren(); }
      summary.hidden = false;
      summary.textContent = "选择会话后，可在此原地展开最近的话题总结。";
      topicsEl.replaceChildren();
      if (runBtn) {
        runBtn.disabled = true;
        runBtn.textContent = "立即分析本会话";
        runBtn.title = "";
      }
      return;
    }
    if (ctxOpenTopicChat !== selected.id) {
      ctxOpenTopicChat = selected.id;
      ctxOpenTopicKey = null;
    }

    if (live && !analysisHistory.rosterLoaded && !analysisHistory.rosterLoading) {
      loadAnalysisRoster();
    }
    const records = Array.from(analysisHistory?.records?.values?.() || [])
      .filter(item => item.chat === selected.id && item.result)
      .sort((a, b) => (b.analyzed_at || b.created_at || 0) - (a.analyzed_at || a.created_at || 0));
    const latest = records[0] || null;
    const rosterSum = analysisHistory?.summaries?.get?.(selected.id) || null;

    // 主按钮动态联动当前会话的待分析队列计数（有待分析队列时显示「分析已攒队列 (N 条)」）
    const queue = rosterSum?.queue;
    const queueCount = queue?.count || 0;
    const flushing = analysisRuns.has(`queue:${selected.id}`);
    const analyzingNow = Boolean(selected.analyzing || analysisRuns.has(`chat:${selected.id}`));
    if (runBtn) {
      if (flushing) {
        runBtn.disabled = true;
        runBtn.textContent = "正在分析队列…";
        runBtn.title = "";
      } else if (queueCount > 0) {
        runBtn.disabled = Boolean(queue.sealed || (live && !live.online));
        runBtn.textContent = queue.sealed ? `队列分析中 (${queueCount} 条)` : `分析已攒队列 (${queueCount} 条)`;
        runBtn.title = analysisQueueTooltip(queue);
      } else {
        runBtn.disabled = Boolean(analyzingNow || (live && !live.online));
        runBtn.textContent = analyzingNow ? "正在分析…" : "立即分析本会话";
        runBtn.title = "立即对本会话最新消息发起一次增量分析";
      }
    }

    if (live && !latest && !ctxLoadedChats.has(selected.id)) {
      ctxLoadedChats.add(selected.id);
      loadAnalyses(selected.id).then(() => {
        if (selected) syncContextIsland();
      }).catch(() => {});
    }

    if (!latest && !rosterSum?.latest_overview) {
      badge.className = "tag";
      badge.textContent = selected.analyzing || flushing ? "分析中…" : (queueCount ? `待分析 ${queueCount}` : "暂无摘要");
      if (periodSub) periodSub.textContent = queueCount ? `已积累 ${queueCount} 条待分析消息` : "今日暂无分析记录";
      if (actionAlert) { actionAlert.hidden = true; actionAlert.replaceChildren(); }
      summary.hidden = false;
      summary.textContent = queueCount
        ? `点击下方「分析已攒队列 (${queueCount} 条)」即可提炼话题脉络。`
        : "点击下方「立即分析本会话」即可提炼话题脉络。";
      topicsEl.replaceChildren();
      return;
    }

    const r = latest?.result || {};
    const needReply = Boolean(r.needs_reply);
    const [, periodText] = latest ? analysisPeriod(latest) : ["", ""];
    if (periodSub) {
      periodSub.textContent = periodText ? `对话时段 ${periodText}` : (rosterSum?.topic_count ? `今日共 ${rosterSum.topic_count} 个话题` : "最新话题脉络");
    }

    if (needReply) {
      badge.className = "tag attention";
      badge.textContent = "需要回复";
    } else if (r.priority === "high") {
      badge.className = "tag warn";
      badge.textContent = "高优先级";
    } else {
      badge.className = "tag pinned";
      badge.textContent = rosterSum?.topic_count ? `${rosterSum.topic_count} 话题` : "已分析";
    }

    // P0：需要回复时直接展示行动卡片（含一键填入输入框）
    if (actionAlert) {
      if (needReply && (r.reason || r.suggested_reply)) {
        actionAlert.hidden = false;
        actionAlert.replaceChildren();
        if (r.reason) actionAlert.append(element("p", "ctx-alert-reason", r.reason));
        if (r.suggested_reply) {
          actionAlert.append(element("p", "ctx-alert-reply", "建议：" + r.suggested_reply));
          const fillBtn = element("button", "workbench-action primary", "填入回复框");
          fillBtn.type = "button";
          fillBtn.style.marginTop = "6px";
          fillBtn.style.width = "100%";
          fillBtn.addEventListener("click", () => {
            const box = byId("reply-text");
            if (box && !box.disabled) {
              box.value = r.suggested_reply;
              box.dispatchEvent(new Event("input"));
              box.focus();
              showToast("已填入回复框");
            }
          });
          actionAlert.append(fillBtn);
        }
      } else {
        actionAlert.hidden = true;
        actionAlert.replaceChildren();
      }
    }

    // 汇总最近批次话题（最多取前 6 个），默认全部收起，点开任一话题自动收起其余话题（手风琴互斥）
    const allTopics = [];
    for (const rec of records.slice(0, 3)) {
      for (const t of (rec.result?.topics || [])) allTopics.push(t);
      if (allTopics.length >= 6) break;
    }
    if (allTopics.length) {
      summary.hidden = true;
      const currentChatId = selected.id;
      topicsEl.replaceChildren(...allTopics.slice(0, 6).map((t, idx) => {
        const key = `${t.title || ""}::${t.first_at || ""}::${idx}`;
        const det = element("details", "ctx-topic-fold");
        det.name = "ctx-topic-accordion";
        det.dataset.topicKey = key;
        if (ctxOpenTopicChat === currentChatId && ctxOpenTopicKey === key) det.open = true;
        det.addEventListener("toggle", () => {
          if (det.open) {
            ctxOpenTopicChat = currentChatId;
            ctxOpenTopicKey = key;
            for (const sibling of topicsEl.querySelectorAll("details.ctx-topic-fold[open]")) {
              if (sibling !== det) sibling.open = false;
            }
          } else if (ctxOpenTopicChat === currentChatId && ctxOpenTopicKey === key) {
            ctxOpenTopicKey = null;
          }
        });
        const head = element("summary", "ctx-topic-fold-head");
        const left = element("div", "ctx-topic-fold-left");
        left.append(topicChevronSvg(), element("span", "ctx-topic-name", t.title || "核心话题"));
        const meta = element("span", "ctx-topic-meta num", `${t.message_count ?? t.message_ids?.length ?? 0} 条`);
        head.append(left, meta);
        const body = element("div", "ctx-topic-fold-body");
        const range = PersonaClusterGraph.timeRange(t);
        if (range && range !== "时间未记录") {
          body.append(element("div", "ctx-topic-time num", range));
        }
        body.append(renderRichTopicSummary(t.summary || "", t));
        det.append(head, body);
        return det;
      }));
    } else {
      summary.hidden = false;
      summary.textContent = r.summary || rosterSum?.latest_overview || "已完成分析。";
      topicsEl.replaceChildren();
    }
  };
  byId("ctx-run-analyze").addEventListener("click", () => {
    if (!selected) return;
    const sum = analysisHistory?.summaries?.get?.(selected.id);
    if (live && sum?.queue?.count && !sum.queue.sealed) {
      flushAnalysisQueue(selected.id);
    } else {
      analyzeChat(selected, true);
    }
  });
  byId("ctx-open-intel").addEventListener("click", () => {
    if (selected) analysisWorkspace.chat = selected.id;
    setView("analysis");
  });
  byId("ctx-share-agent").addEventListener("click", () => {
    if (selected) openShareToAgent({kind: "chat", chatId: selected.id});
  });
  byId("ctx-backfill-btn").addEventListener("click", () => {
    if (selected) openBackfillForChat(selected);
  });

  // 5. 顶栏导航、灵动岛、分析策略抽屉、全局偏好抽屉、⌘K 指令舱联动
  byId("autopilot-tab").addEventListener("click", () => setView(lastAutopilotSub));
  byId("dynamic-island").addEventListener("click", () => {
    setView(view === "runtime" ? lastPrimarySpace : "runtime");
  });
  byId("dynamic-island").addEventListener("keydown", e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      setView(view === "runtime" ? lastPrimarySpace : "runtime");
    }
  });
  byId("roster-open-runtime").addEventListener("click", () => setView("runtime"));
  byId("close-runtime-sheet").addEventListener("click", () => setView(lastPrimarySpace));
  byId("open-analysis-strategy").addEventListener("click", () => setView("settings"));
  byId("close-settings-drawer").addEventListener("click", () => setView(lastPrimarySpace));

  const scrim = byId("overlay-scrim");
  const prefsDrawer = byId("prefs-drawer");
  const amaTestDrawer = byId("ama-test-drawer");
  const amaGlobalDrawer = byId("ama-global-drawer");
  const amaTraceModal = byId("ama-trace-modal");
  const cmdModal = byId("cmd-modal");
  const amaTraceState = { run: null, tab: "prompt" };

  function renderAmaTraceBody() {
    const body = byId("ama-trace-body");
    const run = amaTraceState.run;
    if (!body || !run) return;
    const trace = run.trace || null;
    const thinking = trace?.thinking || [];
    const toolCalls = trace?.tool_calls || [];
    byId("ama-trace-count-thinking").textContent = String(thinking.length);
    byId("ama-trace-count-tools").textContent = String(toolCalls.length);
    for (const btn of byId("ama-trace-tabs").querySelectorAll("[data-trace-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.traceTab === amaTraceState.tab));
    }
    body.replaceChildren();

    const makeSection = (title, contentNode, copyText = "") => {
      const sec = element("section", "ama-trace-section");
      const head = element("div", "ama-trace-sec-head");
      head.append(element("h4", "", title));
      if (copyText) head.append(copyButton("复制", copyText));
      sec.append(head, contentNode);
      return sec;
    };

    if (amaTraceState.tab === "prompt") {
      if (!trace) {
        body.append(
          makeSection("触发提问（历史记录）", element("pre", "ama-trace-pre", run.query || "（无附加文字）"), run.query || ""),
          element("p", "ama-trace-empty", "这条历史记录生成于追踪采集上线之前，未落库完整 System / User Prompt 与上下文；后续所有新执行均会自动完整记录。"),
        );
        return;
      }
      if (trace.system_prompt) {
        body.append(makeSection("System Prompt（系统指令）", element("pre", "ama-trace-pre", trace.system_prompt), trace.system_prompt));
      }
      if (trace.quoted_messages?.length) {
        const list = element("div", "ama-trace-ctx-list");
        for (const msg of trace.quoted_messages) {
          const card = element("div", "ama-trace-ctx-msg");
          const meta = element("div", "ama-trace-ctx-meta");
          meta.append(
            element("strong", "", `${msg.author || "引用消息"}（${msg.role === "root" ? "引用链根消息" : "直接引用"}）`),
            element("span", "num", msg.time ? messageTime(msg.time) : ""),
          );
          card.append(meta, element("div", "ama-trace-ctx-text", msg.text || ""));
          list.append(card);
        }
        body.append(makeSection(`引用消息（${trace.quoted_messages.length} 条）`, list));
      }
      if (trace.context_messages?.length) {
        const list = element("div", "ama-trace-ctx-list");
        for (const msg of trace.context_messages) {
          const mine = msg.direction === "sent";
          const card = element("div", "ama-trace-ctx-msg" + (mine ? " mine" : ""));
          const meta = element("div", "ama-trace-ctx-meta");
          meta.append(
            element("strong", "", (msg.author || (mine ? "我" : "对方")) + (mine ? " · 我方" : "")),
            element("span", "num", msg.time ? messageTime(msg.time) : ""),
          );
          card.append(meta, element("div", "ama-trace-ctx-text", msg.text || ""));
          list.append(card);
        }
        body.append(makeSection(`上下文对话（${trace.context_messages.length} 条）`, list));
      }
      body.append(makeSection("User Prompt（完整发给 Agent 的用户输入）",
        element("pre", "ama-trace-pre", trace.user_prompt || run.query || "（空）"),
        trace.user_prompt || run.query || ""));
    } else if (amaTraceState.tab === "thinking") {
      if (!thinking.length) {
        body.append(element("p", "ama-trace-empty", trace
          ? "本次执行未收到模型返回的 Thinking / 推理摘要（部分模型或低推理强度不会输出可见思考过程）。"
          : "这条历史记录生成于追踪采集上线之前，未记录模型 Thinking。"));
        return;
      }
      thinking.forEach((item, idx) => {
        const sec = element("section", "ama-trace-section");
        const head = element("div", "ama-trace-sec-head");
        head.append(element("h4", "", `思考片段 #${idx + 1}`), copyButton("复制", item));
        sec.append(head, element("div", "ama-trace-thought", item));
        body.append(sec);
      });
    } else if (amaTraceState.tab === "tools") {
      if (!toolCalls.length) {
        body.append(element("p", "ama-trace-empty", trace
          ? "本次执行未触发任何工具或命令调用（例如纯文本智能判断自动回复默认不调用本机工具）。"
          : "这条历史记录生成于追踪采集上线之前，未记录工具调用明细。"));
        return;
      }
      toolCalls.forEach((tc, idx) => {
        const card = element("div", "ama-trace-tool");
        const head = element("div", "ama-trace-tool-head");
        head.append(
          element("span", "ama-trace-tool-name", `#${idx + 1} · ${tc.name || tc.type || "Tool"}`),
          element("span", "ama-state-pill " + (tc.status === "error" ? "error" : "done"), tc.status === "error" ? "失败" : "完成"),
        );
        card.append(head);
        if (tc.input) {
          card.append(element("div", "ama-trace-ctx-meta", "输入 / 命令"), element("pre", "ama-trace-pre", tc.input));
        }
        if (tc.output) {
          card.append(element("div", "ama-trace-ctx-meta", "返回输出"), element("pre", "ama-trace-pre", tc.output));
        }
        body.append(card);
      });
    } else {
      if (trace?.raw_output) {
        body.append(makeSection("模型原始返回（Raw Output）", element("pre", "ama-trace-pre", trace.raw_output), trace.raw_output));
      }
      if (run.reply_text) {
        body.append(makeSection(`最终输出（${run.reply_mode === "none" ? "未发送 · 仅记录" : "已发送至飞书"}）`,
          element("pre", "ama-trace-pre", run.reply_text), run.reply_text));
      }
      if (run.error) {
        body.append(makeSection("错误信息", element("pre", "ama-trace-pre", amaError(run.error))));
      }
      if (run.steps?.length) {
        const list = element("ol", "ama-timeline");
        for (const step of run.steps) {
          const li = element("li");
          li.append(
            element("time", "num", new Date(step.created_at).toLocaleTimeString("zh-CN", {hour: "2-digit", minute: "2-digit", second: "2-digit"})),
            element("span", "", step.text),
          );
          list.append(li);
        }
        body.append(makeSection("过程事件时间线", list));
      }
      if (run.command_preview) {
        body.append(makeSection("底层执行命令", element("pre", "ama-trace-pre", run.command_preview), run.command_preview));
      }
    }
  }

  window.openAmaTraceModal = async function openAmaTraceModal(run) {
    if (!amaTraceModal || !run) return;
    const state = amaRunStateInfo(run);
    byId("ama-trace-trigger").textContent = run.trigger || "/ama";
    byId("ama-trace-title").textContent = (run.query || "无附加文字").trim().replace(/\s+/g, " ").slice(0, 72);
    const pill = byId("ama-trace-state");
    pill.className = "ama-state-pill " + state.key;
    pill.textContent = state.label;

    const meta = byId("ama-trace-meta");
    const chips = [
      run.chat_name || "",
      new Date(run.created_at).toLocaleString("zh-CN", {month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"}),
      amaToolTitle(run.harness),
      run.model || "",
      run.session_mode === "resume" ? "自动续接" : run.session_mode === "continue" ? "手动续接" : run.session_mode === "new" ? "新会话" : "",
      run.duration_ms != null ? (run.duration_ms / 1000).toFixed(1) + " 秒" : "",
    ].filter(Boolean);
    meta.replaceChildren(...chips.map(text => element("span", "ama-trace-chip", text)));

    amaTraceState.run = run;
    amaTraceState.tab = "prompt";
    scrim.classList.add("open");
    amaTraceModal.classList.add("open");

    if (live && run.trigger_message_id) {
      byId("ama-trace-body").replaceChildren(element("p", "ama-trace-empty", "正在读取完整上下文与轨迹…"));
      try {
        const detail = await dashboardRequest("/api/ama/run/" + encodeURIComponent(run.trigger_message_id));
        if (amaTraceState.run?.trigger_message_id === run.trigger_message_id) {
          amaTraceState.run = detail;
          if (detail.chat_name && !chips.includes(detail.chat_name)) {
            meta.prepend(element("span", "ama-trace-chip", detail.chat_name));
          }
          renderAmaTraceBody();
        }
      } catch (err) {
        byId("ama-trace-body").replaceChildren(element("p", "ama-trace-empty", "读取执行详情失败：" + (err?.message || "未知错误")));
      }
    } else {
      renderAmaTraceBody();
    }
  };

  byId("ama-trace-tabs").addEventListener("click", event => {
    const btn = event.target.closest("[data-trace-tab]");
    if (!btn) return;
    amaTraceState.tab = btn.dataset.traceTab;
    renderAmaTraceBody();
  });
  byId("ama-trace-close").addEventListener("click", () => closeAllOverlays());

  window.closeAuxiliaryModals = function closeAuxiliaryModals(keepScrim = false) {
    prefsDrawer.classList.remove("open");
    amaTestDrawer?.classList.remove("open");
    amaGlobalDrawer?.classList.remove("open");
    amaTraceModal?.classList.remove("open");
    cmdModal.classList.remove("open");
    chPop.classList.remove("open");
    if (!keepScrim && view !== "runtime" && view !== "settings") scrim.classList.remove("open");
  };

  window.openAmaDrawer = function openAmaDrawer(kind) {
    closeAuxiliaryModals(true);
    const target = kind === "test" ? amaTestDrawer : amaGlobalDrawer;
    if (!target) return;
    target.classList.add("open");
    scrim.classList.add("open");
    if (kind === "test") setTimeout(() => byId("ama-test-query")?.focus(), 80);
  };

  byId("ama-open-test-drawer")?.addEventListener("click", () => window.openAmaDrawer("test"));
  byId("close-ama-test-drawer")?.addEventListener("click", () => closeAuxiliaryModals(false));
  byId("ama-open-global-drawer")?.addEventListener("click", () => window.openAmaDrawer("global"));
  byId("ama-open-global-from-menu")?.addEventListener("click", () => window.openAmaDrawer("global"));
  byId("close-ama-global-drawer")?.addEventListener("click", () => closeAuxiliaryModals(false));

  byId("open-prefs-btn").addEventListener("click", () => {
    closeAuxiliaryModals(true);
    prefsDrawer.classList.add("open");
    scrim.classList.add("open");
  });
  byId("close-prefs-drawer").addEventListener("click", () => closeAuxiliaryModals(false));
  byId("prefs-open-analysis-settings").addEventListener("click", () => {
    closeAuxiliaryModals(true);
    setView("settings");
  });
  byId("prefs-open-runtime").addEventListener("click", () => {
    closeAuxiliaryModals(true);
    setView("runtime");
  });

  function openCmdModal() {
    closeAuxiliaryModals(true);
    cmdModal.classList.add("open");
    scrim.classList.add("open");
    const inp = byId("cmd-search-input");
    inp.value = "";
    filterCmdList("");
    setTimeout(() => inp.focus(), 40);
  }
  function filterCmdList(q) {
    const key = q.trim().toLowerCase();
    for (const btn of byId("cmd-list").querySelectorAll(".cmd-item")) {
      btn.hidden = Boolean(key && !btn.textContent.toLowerCase().includes(key));
    }
  }
  byId("open-cmd-btn").addEventListener("click", openCmdModal);
  byId("cmd-search-input").addEventListener("input", e => filterCmdList(e.target.value));
  byId("cmd-list").addEventListener("click", e => {
    const cmd = e.target.closest("[data-cmd]")?.dataset.cmd;
    if (!cmd) return;
    closeAuxiliaryModals(false);
    const [group, arg] = cmd.split(":");
    if (group === "space" || group === "overlay") setView(arg);
    else if (group === "layout" && arg === "zen") { setView("chat"); toggleZen(); }
    else if (group === "channel") switchChannel(arg);
    else if (group === "theme") {
      const cur = document.body.getAttribute("data-mode");
      setThemePref(cur === "dark" ? "light" : "dark");
    }
  });

  scrim.addEventListener("click", () => {
    if (view === "runtime" || view === "settings") setView(lastPrimarySpace);
    closeAuxiliaryModals(false);
  });

  window.addEventListener("keydown", e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (cmdModal.classList.contains("open")) closeAuxiliaryModals(false);
      else openCmdModal();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "[" && view === "chat") {
      e.preventDefault();
      toggleSide("left");
    } else if ((e.metaKey || e.ctrlKey) && e.key === "]" && view === "chat") {
      e.preventDefault();
      toggleSide("right");
    } else if (e.key === "Escape") {
      if (cmdModal.classList.contains("open") || prefsDrawer.classList.contains("open") ||
          amaTestDrawer?.classList.contains("open") || amaGlobalDrawer?.classList.contains("open")) {
        closeAuxiliaryModals(false);
      } else if (view === "runtime" || view === "settings") {
        setView(lastPrimarySpace);
      }
    }
  });

  window.addEventListener("resize", syncSpaceIndicator);
  requestAnimationFrame(() => {
    syncSpaceIndicator();
    syncContextIsland();
    syncUnreadSpaceBadge();
  });
})();


/* ==================== 深度结构交互联动 ==================== */
(() => {
  // 1. 顶栏弹性指示器 ResizeObserver：徽标出现/变化时 100% 精准贴合，彻底杜绝错位
  const nav = byId("space-switcher");
  if (nav && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => requestAnimationFrame(syncSpaceIndicator));
    ro.observe(nav);
    for (const btn of nav.querySelectorAll("button")) ro.observe(btn);
  }
  const origSyncBadge = syncUnreadSpaceBadge;
  window.syncUnreadSpaceBadge = function() {
    origSyncBadge();
    requestAnimationFrame(syncSpaceIndicator);
  };

  // 2. 消息空间左栏单行筛选下拉菜单
  const kindTrigger = byId("kind-trigger");
  const feedKinds = byId("feed-kinds");
  if (kindTrigger && feedKinds) {
    kindTrigger.addEventListener("click", e => {
      e.stopPropagation();
      const willOpen = feedKinds.hidden;
      feedKinds.hidden = !willOpen;
      kindTrigger.setAttribute("aria-expanded", String(willOpen));
    });
    feedKinds.addEventListener("click", () => {
      feedKinds.hidden = true;
      kindTrigger.setAttribute("aria-expanded", "false");
    });
    document.addEventListener("click", e => {
      if (!e.target.closest("#kind-menu-wrap")) {
        feedKinds.hidden = true;
        kindTrigger.setAttribute("aria-expanded", "false");
      }
    });
  }

  // 3. 情报中心右侧「更多 ⋯」玻璃弹出菜单
  const wsMoreBtn = byId("ws-more-btn");
  const wsMoreMenu = byId("ws-more-menu");
  if (wsMoreBtn && wsMoreMenu) {
    wsMoreBtn.addEventListener("click", e => {
      e.stopPropagation();
      const open = wsMoreMenu.hidden;
      wsMoreMenu.hidden = !open;
      wsMoreBtn.setAttribute("aria-expanded", String(open));
    });
    wsMoreMenu.addEventListener("click", () => {
      wsMoreMenu.hidden = true;
      wsMoreBtn.setAttribute("aria-expanded", "false");
    });
    document.addEventListener("click", e => {
      if (!e.target.closest(".record-more-wrap")) document.querySelectorAll(".record-more-menu").forEach(m => { m.hidden = true; });
      if (!e.target.closest("#ws-more-wrap")) {
        wsMoreMenu.hidden = true;
        wsMoreBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  // 4. 分身引擎 3 子舱（执行历史 [最高优默认] | 快捷指令 · AMA | 自动回复策略）
  const toolsTab = byId("ama-tools-tab");
  const amaTab = byId("ama-tab");
  const autoTab = byId("auto-tab");

  window.setAmaMode = function setAmaMode(mode) {
    setView(mode === "tools" ? "history" : "ama");
  };
  if (toolsTab) toolsTab.addEventListener("click", () => setView("history"));
  if (amaTab) amaTab.addEventListener("click", () => setView("ama"));
  if (autoTab) autoTab.addEventListener("click", () => setView("auto"));

  // 5. Apple Liquid Glass 自定义下拉菜单增强（彻底替换分身引擎与抽屉内全部原生 OS <select> 弹框）
  const glassSelectMap = new WeakMap();
  let activeGlassMenu = null;
  let activeGlassTrigger = null;

  function closeGlassSelectMenu() {
    if (activeGlassMenu) {
      activeGlassMenu.remove();
      activeGlassMenu = null;
    }
    if (activeGlassTrigger) {
      activeGlassTrigger.setAttribute("aria-expanded", "false");
      activeGlassTrigger = null;
    }
  }

  let syncingGlassSelects = false;

  function syncOneGlassSelect(sel) {
    const entry = glassSelectMap.get(sel);
    if (!entry) return;
    const {wrap, trigger, label} = entry;
    if (wrap.hidden !== sel.hidden) wrap.hidden = sel.hidden;
    if (trigger.disabled !== sel.disabled) trigger.disabled = sel.disabled;
    const opt = sel.selectedOptions?.[0] || sel.options?.[sel.selectedIndex] || sel.options?.[0];
    const nextText = opt ? opt.textContent : "";
    if (label.textContent !== nextText) label.textContent = nextText;
    const isPh = Boolean(opt && opt.value === "" && sel.id === "ama-template");
    label.classList.toggle("is-placeholder", isPh);
  }

  function openGlassSelectMenu(sel, trigger) {
    if (sel.disabled || !sel.options.length) return;
    const wasSame = activeGlassTrigger === trigger;
    closeGlassSelectMenu();
    if (wasSame) return;

    const menu = document.createElement("div");
    menu.className = "glass-select-portal";
    menu.setAttribute("role", "listbox");
    const checkSvg = '<svg class="glass-select-option-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';

    [...sel.options].forEach((opt, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "glass-select-option";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(opt.value === sel.value && idx === sel.selectedIndex));
      btn.disabled = opt.disabled;
      const text = document.createElement("span");
      text.textContent = opt.textContent;
      btn.append(text);
      btn.insertAdjacentHTML("beforeend", checkSvg);
      btn.addEventListener("click", () => {
        if (sel.value !== opt.value || sel.selectedIndex !== idx) {
          sel.selectedIndex = idx;
          sel.value = opt.value;
          sel.dispatchEvent(new Event("input", {bubbles: true}));
          sel.dispatchEvent(new Event("change", {bubbles: true}));
        }
        syncOneGlassSelect(sel);
        closeGlassSelectMenu();
        trigger.focus();
      });
      menu.append(btn);
    });

    document.body.append(menu);
    const rect = trigger.getBoundingClientRect();
    const menuW = Math.max(rect.width, 176);
    menu.style.width = menuW + "px";
    const menuH = Math.min(menu.scrollHeight || 220, 290);
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const left = Math.min(Math.max(10, rect.left), window.innerWidth - menuW - 10);
    menu.style.left = left + "px";
    if (spaceBelow < menuH && rect.top > menuH + 12) {
      menu.style.top = Math.max(10, rect.top - menuH - 6) + "px";
    } else {
      menu.style.top = (rect.bottom + 6) + "px";
    }

    trigger.setAttribute("aria-expanded", "true");
    activeGlassMenu = menu;
    activeGlassTrigger = trigger;
  }

  function enhanceGlassSelect(sel) {
    if (!sel || glassSelectMap.has(sel)) return;
    if (sel.hasAttribute("hidden") || sel.getAttribute("aria-hidden") === "true") return;
    const wrap = document.createElement("span");
    const isInline = sel.classList.contains("ama-template-inline") || Boolean(sel.closest(".ama-step-toolbar, .ama-step-footer"));
    wrap.className = "glass-select-wrap" + (isInline ? " is-inline" : "");

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "glass-select-trigger" + (sel.classList.contains("ama-template-inline") ? " is-pill" : "");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    if (sel.getAttribute("aria-label")) trigger.setAttribute("aria-label", sel.getAttribute("aria-label"));

    const label = document.createElement("span");
    label.className = "glass-select-label";
    trigger.append(label);
    trigger.insertAdjacentHTML("beforeend", '<svg class="glass-select-caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4.5 6 3.5 4 3.5-4"/></svg>');

    sel.parentNode.insertBefore(wrap, sel);
    wrap.append(sel, trigger);
    sel.classList.add("glass-select-native");
    sel.tabIndex = -1;

    glassSelectMap.set(sel, {wrap, trigger, label});
    syncOneGlassSelect(sel);

    trigger.addEventListener("click", e => {
      e.stopPropagation();
      openGlassSelectMenu(sel, trigger);
    });
    trigger.addEventListener("keydown", e => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openGlassSelectMenu(sel, trigger);
      }
    });
    sel.addEventListener("change", () => syncOneGlassSelect(sel));
    sel.addEventListener("input", () => syncOneGlassSelect(sel));

    const mo = new MutationObserver(() => syncOneGlassSelect(sel));
    mo.observe(sel, {childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "hidden"]});
  }

  window.syncGlassSelects = function syncGlassSelects() {
    if (syncingGlassSelects) return;
    syncingGlassSelects = true;
    try {
      const roots = [byId("autopilot-shell"), byId("ama-test-drawer"), byId("ama-global-drawer")].filter(Boolean);
      for (const root of roots) {
        for (const sel of root.querySelectorAll("select")) {
          enhanceGlassSelect(sel);
          syncOneGlassSelect(sel);
        }
      }
    } finally {
      syncingGlassSelects = false;
    }
  };

  document.addEventListener("click", e => {
    if (activeGlassMenu && !activeGlassMenu.contains(e.target) && !activeGlassTrigger?.contains(e.target)) {
      closeGlassSelectMenu();
    }
  });
  window.addEventListener("keydown", e => {
    if (e.key === "Escape" && activeGlassMenu) {
      e.stopPropagation();
      closeGlassSelectMenu();
    }
  }, true);
  window.addEventListener("resize", closeGlassSelectMenu);
  window.addEventListener("scroll", e => {
    if (activeGlassMenu && !activeGlassMenu.contains(e.target)) closeGlassSelectMenu();
  }, true);

  // 仅监听动态步骤列表的新增下拉框，杜绝全表单递归触发
  const stepListEl = byId("ama-step-list");
  if (stepListEl) {
    new MutationObserver(() => {
      if (!syncingGlassSelects) window.syncGlassSelects();
    }).observe(stepListEl, {childList: true});
  }
  const origSetAmaInput = setAmaInput;
  window.setAmaInput = function(input, value) {
    origSetAmaInput(input, value);
    if (input?.tagName === "SELECT") syncOneGlassSelect(input);
  };

  requestAnimationFrame(() => {
    window.syncGlassSelects();
    syncSpaceIndicator();
  });
})();


/* ==================== v6 偏好联动与分析策略分页 ==================== */
(() => {
  // 1. 分场景自动已读开关（群聊默认开 / 私聊默认关）
  const grpSw = byId("pref-autoread-group");
  const dmSw = byId("pref-autoread-dm");
  function syncAutoReadUI() {
    if (grpSw) grpSw.setAttribute("aria-checked", String(autoReadSettings.group));
    if (dmSw) dmSw.setAttribute("aria-checked", String(autoReadSettings.dm));
  }
  function toggleAutoRead(kind) {
    autoReadSettings[kind] = !autoReadSettings[kind];
    try {
      localStorage.setItem("persona.autoRead." + kind, autoReadSettings[kind] ? "1" : "0");
    } catch {}
    syncAutoReadUI();
    if (typeof watchUnread === "function") watchUnread();
    showToast((kind === "group" ? "群聊" : "私聊") + "自动同步已读已" + (autoReadSettings[kind] ? "开启" : "关闭"));
  }
  if (grpSw) grpSw.addEventListener("click", () => toggleAutoRead("group"));
  if (dmSw) dmSw.addEventListener("click", () => toggleAutoRead("dm"));
  syncAutoReadUI();

  // 2. 发送快捷键偏好分段器双向同步 #send-key
  const sendKeyGroup = byId("prefs-sendkey-group");
  const sendKeySelect = byId("send-key");
  const composerNote = byId("composer-note");
  function syncSendKeyUI() {
    const val = sendKeySelect?.value || "ctrl";
    if (sendKeyGroup) {
      for (const b of sendKeyGroup.querySelectorAll("button[data-sendkey-pref]")) {
        b.setAttribute("aria-pressed", String(b.dataset.sendkeyPref === val));
      }
    }
    if (composerNote && live) {
      composerNote.textContent = val === "enter" ? "Enter 发送 · Shift+Enter 换行" : "⌘/Ctrl + Enter 发送 · Shift+Enter 换行";
    }
  }
  if (sendKeyGroup && sendKeySelect) {
    sendKeyGroup.addEventListener("click", e => {
      const val = e.target.closest("button[data-sendkey-pref]")?.dataset.sendkeyPref;
      if (!val) return;
      sendKeySelect.value = val;
      sendKeySelect.dispatchEvent(new Event("change"));
      syncSendKeyUI();
      showToast(val === "enter" ? "已切换为 Enter 直接发送" : "已切换为 ⌘/Ctrl + Enter 发送");
    });
    syncSendKeyUI();
  }

  // 3. 分析策略抽屉 3 分段标签切换
  const settingsView = byId("settings-view");
  const settingsTabs = byId("settings-subtabs");
  if (settingsView && settingsTabs) {
    settingsView.dataset.settingsTab = "trigger";
    settingsTabs.addEventListener("click", e => {
      const tab = e.target.closest("button[data-settings-tab]")?.dataset.settingsTab;
      if (!tab) return;
      settingsView.dataset.settingsTab = tab;
      for (const b of settingsTabs.querySelectorAll("button[data-settings-tab]")) {
        b.setAttribute("aria-selected", String(b === e.target.closest("button")));
      }
    });
  }
})();


/* ==================== v7 引用跳转高亮 & 上滑自动加载历史 ==================== */
async function jumpToReferencedMessage(targetId) {
  if (!targetId) return;
  const findTarget = () => {
    const inner = byId("transcript-inner");
    if (!inner) return null;
    for (const el of inner.querySelectorAll("[data-id]")) {
      if (el.dataset.id === String(targetId)) return el;
    }
    return null;
  };
  let el = findTarget();
  if (!el && live && selected?.nextBefore && live.online) {
    showToast("正在向上回溯定位原消息…");
    for (let i = 0; i < 6 && !el && selected?.nextBefore; i++) {
      await loadHistory(selected, {older: true});
      el = findTarget();
    }
  }
  if (!el) {
    showToast("未找到更早的被引用消息");
    return;
  }
  el.scrollIntoView({block: "center", behavior: "smooth"});
  el.classList.remove("jump-flash");
  void el.offsetWidth;
  el.classList.add("jump-flash");
  setTimeout(() => el.classList.remove("jump-flash"), 1900);
}

(() => {
  const transcript = byId("transcript");
  if (!transcript) return;
  let autoOlderLock = false;
  transcript.addEventListener("scroll", () => {
    if (autoOlderLock || !live || !live.online || !selected) return;
    if (!selected.nextBefore || selected.loading || selected.loadingOlder) return;
    if (transcript.scrollTop <= 96) {
      autoOlderLock = true;
      Promise.resolve(loadHistory(selected, {older: true})).finally(() => {
        setTimeout(() => { autoOlderLock = false; }, 350);
      });
    }
  }, {passive: true});
})();

