"use strict";

// This renderer is shared by the dashboard and the self-contained HTML export.
function personaClusterGraph() {
  const palette = [
    "#2563eb", "#ea580c", "#16a34a", "#db2777", "#7c3aed", "#ca8a04",
    "#0891b2", "#dc2626", "#65a30d", "#4f46e5", "#d97706", "#0d9488",
  ];
  const css = `
    .cluster { --graph-paper: var(--sheet, #f8faff); --graph-card: var(--white, #fff);
      --graph-ink: var(--ink, #1a2233); --graph-muted: var(--ink-3, #637088);
      --graph-rule: var(--rule, #dce4ef); --graph-radial: var(--graph-bg-radial, #f0f5ff); color: var(--graph-ink); }
    .cluster, .cluster * { box-sizing: border-box; }
    .cluster-stage { display: grid; grid-template-columns: minmax(0, 1fr) 244px; align-items: start; gap: 14px; }
    .cluster-canvas, .cluster-inspector { min-width: 0; border: 1px solid var(--graph-rule); border-radius: 20px; background: var(--graph-card); }
    .cluster-canvas { position: relative; overflow: hidden; }
    .graph-svg { display: block; width: 100%; height: clamp(330px, 38vw, 480px); touch-action: none; user-select: none;
      cursor: grab; background: radial-gradient(ellipse at center, var(--graph-radial), var(--graph-paper));
      --graph-overlap: #d97706; }
    .graph-svg:active { cursor: grabbing; }
    .graph-svg [role=button] { cursor: pointer; }
    .graph-svg .cluster-person { cursor: grab; }
    .graph-svg [role=button]:focus-visible { outline: none; filter: drop-shadow(0 0 3px #2155ba); }
    .graph-svg text { pointer-events: none; fill: var(--graph-ink); }
    .graph-svg .cluster-initial { fill: white; }
    .graph-svg .cluster-topic-meta { fill: var(--topic-color); }
    .cluster-overlap { fill: none; stroke: var(--graph-overlap); stroke-width: 2; stroke-dasharray: 3 2; }
    .cluster-zoom { position: absolute; top: 8px; right: 8px; display: flex; gap: 4px; }
    .cluster-zoom button { min-height: 28px; min-width: 27px; border: 1px solid var(--graph-rule);
      border-radius: 6px; background: var(--graph-card); color: var(--graph-ink); font: inherit; cursor: pointer; }
    .cluster-zoom button:hover, .cluster-item:hover { border-color: #2f67dc; }
    .cluster-legend { padding: 8px 10px; display: flex; gap: 6px 10px; flex-wrap: wrap;
      border-top: 1px solid var(--graph-rule); font-size: 11px; color: var(--graph-muted); }
    .cluster-dot { display: inline-block; width: 8px; height: 8px; flex: 0 0 auto; border-radius: 50%; margin-right: 5px; }
    .cluster-inspector { padding: 12px; font-size: 12px; overflow-wrap: anywhere; }
    .cluster-inspector h2 { font-size: 12px; color: var(--graph-muted); margin: 0 0 8px; font-weight: 600; }
    .cluster-inspector h3 { font-size: 13px; margin: 0 0 6px; font-weight: 680; }
    .cluster-inspector p { margin: 0 0 8px; color: var(--graph-muted); white-space: pre-wrap; }
    .cluster-summary { max-height: 14em; overflow-y: auto; }
    .cluster-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin: 8px 0 12px; }
    .cluster-stat { display: grid; gap: 2px; padding: 6px 8px; border-radius: 7px; background: var(--graph-paper); }
    .cluster-stat span { font-size: 11px; color: var(--graph-muted); }
    .cluster-stat b { font-size: 14px; font-variant-numeric: tabular-nums; }
    .cluster-list { display: grid; gap: 4px; max-height: 265px; overflow-y: auto; }
    .cluster-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%;
      padding: 5px 7px; border: 1px solid transparent; border-radius: 7px; background: var(--graph-paper);
      color: var(--graph-ink); font: inherit; text-align: left; cursor: pointer; }
    .cluster-item > :last-child { flex: none; color: var(--graph-muted); font-size: 11px; }
    .cluster-person-label { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
    .cluster-avatar { display: grid; position: relative; place-items: center; overflow: hidden; flex: none;
      width: 20px; height: 20px; border-radius: 50%; color: white; font-size: 10px; font-weight: 650; }
    .cluster-avatar img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
    .cluster-empty { min-height: 135px; display: grid; place-items: center; text-align: center; padding: 20px;
      border: 1px dashed var(--graph-rule); border-radius: 11px; color: var(--graph-muted); }
    @container (max-width: 700px) { .cluster-stage { grid-template-columns: 1fr; } }
    @media (max-width: 820px) { .cluster-stage { grid-template-columns: 1fr; } }
    .cluster-root { container-type: inline-size; }
  `;
  let instance = 0;
  const clock = new Intl.DateTimeFormat("zh-CN", {hour: "2-digit", minute: "2-digit", hourCycle: "h23"});
  const day = new Intl.DateTimeFormat("zh-CN", {month: "2-digit", day: "2-digit"});
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function svgNode(tag, attributes, text) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
    if (text != null) el.textContent = text;
    return el;
  }

  function color(value) {
    let hash = 0;
    for (const char of value) hash = (Math.imul(31, hash) + char.codePointAt(0)) >>> 0;
    return palette[hash % palette.length];
  }

  function topicColor(topic) {
    const key = topic.topic_key?.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
    return color(key || topic.title.normalize("NFC"));
  }

  function initial(name) {
    return Array.from(name.trim())[0] || "?";
  }

  function timeRange(topic) {
    const {start_at: start, end_at: end} = topic;
    if (!start || !end) return "时间未记录";
    const from = clock.format(start), to = clock.format(end);
    if (day.format(start) !== day.format(end)) return `${day.format(start)} ${from}–${day.format(end)} ${to}`;
    return from === to ? from : `${from}–${to}`;
  }

  function dateLabel(stats) {
    return stats.range === "week" ? `${stats.start_date} – ${stats.end_date}` : stats.end_date;
  }

  function button(label, action, title = label) {
    const el = node("button", "", label);
    el.type = "button";
    el.title = title;
    el.onclick = action;
    return el;
  }

  function titleText(value, max) {
    const chars = Array.from(value);
    return chars.length > max ? chars.slice(0, max).join("") + "…" : value;
  }

  function charUnits(ch) {
    return ch.charCodeAt(0) <= 0x7f ? .56 : 1;
  }

  function textUnits(text) {
    let sum = 0;
    for (const ch of Array.from(text)) sum += charUnits(ch);
    return sum;
  }

  function clipByUnits(value, maxUnits = 20) {
    const chars = Array.from(String(value || "").trim());
    let units = 0;
    let out = "";
    for (let i = 0; i < chars.length; i++) {
      const next = units + charUnits(chars[i]);
      if (next > maxUnits) return out.trimEnd() + "…";
      units = next;
      out += chars[i];
    }
    return out;
  }

  function wrapTitle(value, maxUnits = 20) {
    const text = clipByUnits(value, maxUnits);
    const chars = Array.from(text);
    const total = textUnits(text);
    if (total <= 10.5 || chars.length <= 10) return [text];
    const target = total / 2;
    let best = Math.ceil(chars.length / 2);
    let bestScore = Infinity;
    let acc = 0;
    for (let i = 1; i < chars.length; i++) {
      acc += charUnits(chars[i - 1]);
      const diff = Math.abs(acc - target);
      const midWord = /[A-Za-z0-9]/.test(chars[i - 1]) && /[A-Za-z0-9]/.test(chars[i]);
      const leadingPunct = /[、，。：；！？）】》,.:;!?]/.test(chars[i]);
      const afterPunct = /[、，。：；！？\s]/.test(chars[i - 1]);
      const score = diff + (midWord ? 1.8 : 0) + (leadingPunct ? 2.5 : 0) - (afterPunct ? .35 : 0);
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    const line1 = chars.slice(0, best).join("").trim();
    const line2 = chars.slice(best).join("").trim();
    return line2 ? [line1, line2] : [line1];
  }

  function nearPoint(x, y, accepts) {
    // A fixed spiral places even identical starting points deterministically.
    for (let i = 0; i < 900; i++) {
      const radius = 9 * Math.sqrt(i), angle = i * 2.399963229728653;
      const px = x + radius * Math.cos(angle), py = y + radius * Math.sin(angle);
      if (accepts(px, py)) return {x: px, y: py};
    }
    return null;
  }

  function hitsBadge(x, y, radius, topic) {
    // Closest point on the badge's axis-aligned bounding box to the avatar center.
    const dx = Math.max(0, Math.abs(x - topic.lx) - topic.bw / 2);
    const dy = Math.max(0, Math.abs(y - topic.ly) - topic.bh / 2);
    return dx * dx + dy * dy < radius * radius;
  }

  function orderTopicsByAffinity(rawTopics, people) {
    if (rawTopics.length <= 3) return rawTopics;
    const affinity = new Map();
    const pairKey = (a, b) => a < b ? `${a}|${b}` : `${b}|${a}`;
    for (const person of people || []) {
      const list = person.topics || [];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const k = pairKey(list[i].topic_id, list[j].topic_id);
          affinity.set(k, (affinity.get(k) || 0) + Math.min(list[i].count || 1, list[j].count || 1) + 1);
        }
      }
    }
    const remaining = [...rawTopics];
    const ordered = [remaining.shift()];
    while (remaining.length) {
      const last = ordered[ordered.length - 1];
      let bestIdx = 0;
      let bestScore = -1;
      for (let i = 0; i < remaining.length; i++) {
        const candidate = remaining[i];
        const score = (affinity.get(pairKey(last.id, candidate.id)) || 0) * 1000 + (candidate.message_count || 0);
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      ordered.push(remaining.splice(bestIdx, 1)[0]);
    }
    return ordered;
  }

  function layout(graph) {
    const orderedTopics = orderTopicsByAffinity(graph.topics, graph.people);
    const n = orderedTopics.length;
    const peopleFactor = Math.sqrt(Math.max(1, graph.people.length));
    const rx = n === 1 ? 0 : n === 2 ? 95 : n <= 4 ? 122
      : clamp(128 + Math.sqrt(n) * 32 + peopleFactor * 4.2, 165, 272);
    const ry = rx * .84;
    const width = Math.max(700, 2 * rx + 420, peopleFactor * 108);
    let height = Math.max(500, 2 * ry + 370, peopleFactor * 94);
    const cx = width / 2, cy = height / 2;
    const topics = [];
    for (const [index, source] of orderedTopics.entries()) {
      const angle = (n === 2 ? Math.PI : -Math.PI / 2) + index * 2 * Math.PI / n;
      const ux = Math.cos(angle), uy = Math.sin(angle);
      const x = cx + rx * ux, y = cy + ry * uy;
      const meta = `${source.message_count} 条 · ${timeRange(source)}`;
      const titleLines = wrapTitle(source.title, 20);
      const maxLineUnits = Math.max(...titleLines.map(textUnits));
      const bw = clamp(Math.max(maxLineUnits * 13.8 + 36, meta.length * 6.5 + 24), 144, 246);
      const bh = titleLines.length > 1 ? 66 : 48;
      const halo = clamp(92 + Math.sqrt(source.message_count) * 3.4 + Math.sqrt(source.participant_count) * 4.5, 102, 168);
      const anchor = nearPoint(x + ux * (halo * .68), y + uy * (halo * .68), (px, py) =>
        px >= bw / 2 + 12 && px <= width - bw / 2 - 12 && py >= bh / 2 + 12 && py <= height - bh / 2 - 12 &&
        topics.every(topic => Math.abs(px - topic.lx) >= (bw + topic.bw) / 2 + 10 || Math.abs(py - topic.ly) >= (bh + topic.bh) / 2 + 10));
      const point = anchor || {x: cx, y: height + bh / 2 + 12};
      if (!anchor) height += bh + 20;
      topics.push({...source, x, y, lx: point.x, ly: point.y, bw, bh, titleLines, halo, fullHalo: halo, meta, color: palette[index % palette.length]});
    }
    const maxIdleHalo = n <= 4 ? 260 : n <= 8 ? 185 : 158;
    const byTopic = new Map(topics.map(topic => [topic.id, topic]));
    const cells = new Map(), bucketSize = 72;
    const cellKey = (x, y) => `${x},${y}`;
    function room(x, y, radius) {
      if (x < radius + 16 || x > width - radius - 16 || y < radius + 12 || y > height - radius - 30) return false;
      if (topics.some(topic => hitsBadge(x, y, radius + 10, topic))) return false;
      const col = Math.floor(x / bucketSize), row = Math.floor(y / bucketSize);
      for (let i = col - 1; i <= col + 1; i++) {
        for (let j = row - 1; j <= row + 1; j++) {
          for (const person of cells.get(cellKey(i, j)) || []) {
            if (Math.hypot(x - person.x, y - person.y) < radius + person.radius + 14) return false;
          }
        }
      }
      return true;
    }
    const people = [];
    const ordered = [...graph.people].sort((a, b) => Number(b.overlap) - Number(a.overlap) || b.total_messages - a.total_messages);
    for (const source of ordered) {
      const entries = source.topics
        .map(row => ({topic: byTopic.get(row.topic_id), weight: Math.pow(row.count || 1, 1.45)}))
        .filter(item => item.topic);
      const memberships = entries.map(item => item.topic);
      const totalWeight = entries.reduce((sum, item) => sum + item.weight, 0) || 1;
      const radius = clamp(10 + Math.sqrt(source.total_messages) * 2.2, 14, 26);
      const tx = entries.reduce((sum, item) => sum + item.topic.x * item.weight, 0) / totalWeight;
      const ty = entries.reduce((sum, item) => sum + item.topic.y * item.weight, 0) / totalWeight;
      let point;
      if (source.overlap) {
        // Keep shared speakers in the intersection whenever there is still room in it.
        point = nearPoint(tx, ty, (x, y) => room(x, y, radius) && memberships.every(topic =>
          Math.hypot(x - topic.x, y - topic.y) + radius <= topic.halo));
      }
      if (!point) {
        const angle = Math.atan2(ty - cy, tx - cx) + 1.05;
        const offset = source.overlap ? 0 : 28;
        point = nearPoint(tx + offset * Math.cos(angle), ty + offset * Math.sin(angle), (x, y) => room(x, y, radius));
      }
      if (!point) {
        point = {x: cx, y: height + radius + 16};
        height += radius * 2 + 50;
      }
      for (const topic of memberships) {
        const reach = Math.hypot(point.x - topic.x, point.y - topic.y) + radius + 5;
        topic.fullHalo = Math.max(topic.fullHalo, reach);
        if (!source.overlap || reach <= maxIdleHalo) {
          topic.halo = Math.min(maxIdleHalo, Math.max(topic.halo, reach));
        }
      }
      const person = {...source, ...point, radius, color: color(source.sender_id || source.author), edges: []};
      people.push(person);
      const cell = cellKey(Math.floor(point.x / bucketSize), Math.floor(point.y / bucketSize));
      if (!cells.has(cell)) cells.set(cell, []);
      cells.get(cell).push(person);
    }
    return {width, height, topics, byTopic, people, byPerson: new Map(people.map(person => [person.id, person]))};
  }

  function mount(root, graph, options = {}) {
    const avatarUrl = options.avatarUrl || (() => null);
    const richText = options.richText || node;
    const style = node("style", "", css);
    const frame = node("div", "cluster cluster-root");
    root.replaceChildren(style, frame);
    if (!graph.topics.length) {
      frame.append(node("p", "cluster-empty", "这个时段还没有已打标的话题。"));
      return {select() {}, setOverlap() {}, selected: () => null};
    }
    const g = layout(graph);
    const stage = node("div", "cluster-stage");
    const canvas = node("div", "cluster-canvas");
    const inspector = node("aside", "cluster-inspector");
    inspector.setAttribute("aria-label", "图谱详情");
    const svg = svgNode("svg", {class: "graph-svg", role: "group", "aria-label": "话题与发言人的关系图"});
    const defs = svgNode("defs", {});
    const layers = Array.from({length: 4}, () => svgNode("g", {}));
    svg.append(defs, ...layers);
    const zoomButtons = node("div", "cluster-zoom");
    zoomButtons.append(button("＋", () => zoom(1.25), "放大"), button("−", () => zoom(.8), "缩小"),
      button("复位", () => { viewBox = {...originalBox}; updateViewBox(); }, "恢复全图"));
    const legend = node("div", "cluster-legend");
    canvas.append(svg, zoomButtons, legend);
    stage.append(canvas, inspector);
    frame.append(stage);

    let selected = null, showOverlap = options.showOverlap !== false, pointer = null;
    const originalBox = {x: 0, y: 0, w: g.width, h: g.height};
    let viewBox = {...originalBox};
    updateViewBox();
    const clipPrefix = `cluster-avatar-${++instance}-`;

    function dot(tint) {
      const el = node("span", "cluster-dot");
      el.style.backgroundColor = tint;
      return el;
    }

    const baseFillOpacity = g.topics.length <= 4 ? .13 : g.topics.length <= 8 ? .055 : .025;
    const baseStrokeOpacity = g.topics.length <= 4 ? .78 : g.topics.length <= 8 ? .55 : .38;
    const baseEdgeOpacity = graph.edges.length > 45 ? .32 : graph.edges.length > 25 ? .48 : .65;
    for (const topic of g.topics) {
      const {id, x, y, lx, ly, halo, color: tint, bw, bh, titleLines} = topic;
      topic.haloNode = svgNode("circle", {cx: x, cy: y, r: halo, fill: tint, "fill-opacity": baseFillOpacity, stroke: tint,
        "stroke-width": g.topics.length <= 8 ? 2 : 1.5, "stroke-opacity": baseStrokeOpacity, "stroke-dasharray": "7 4"});
      layers[0].append(topic.haloNode);
      const badge = topic.element = svgNode("g", {transform: `translate(${lx},${ly})`, tabindex: 0, role: "button",
        "data-graph-topic": id, "aria-label": `${topic.title}，${topic.message_count} 条消息`});
      badge.style.setProperty("--topic-color", tint);
      const twoLine = titleLines.length > 1;
      badge.append(
        svgNode("rect", {x: -bw / 2, y: -bh / 2, width: bw, height: bh, rx: 10,
          fill: "var(--graph-card)", stroke: tint, "stroke-width": 2}),
        svgNode("circle", {cx: -bw / 2 + 12, cy: twoLine ? -14 : -6, r: 4, fill: tint}));
      if (twoLine) {
        badge.append(
          svgNode("text", {x: 5, y: -11, "text-anchor": "middle", "font-size": 13, "font-weight": 680}, titleLines[0]),
          svgNode("text", {x: 5, y: 6, "text-anchor": "middle", "font-size": 13, "font-weight": 680}, titleLines[1]),
          svgNode("text", {class: "cluster-topic-meta", y: 23, "text-anchor": "middle", "font-size": 11, "font-weight": 600}, topic.meta));
      } else {
        badge.append(
          svgNode("text", {x: 5, y: -3, "text-anchor": "middle", "font-size": 13, "font-weight": 680}, titleLines[0]),
          svgNode("text", {class: "cluster-topic-meta", y: 15, "text-anchor": "middle", "font-size": 11, "font-weight": 600}, topic.meta));
      }
      badge.onclick = () => toggle("topic", id);
      bindKey(badge, () => toggle("topic", id));
      layers[2].append(badge);
      const item = node("span");
      item.append(dot(tint), document.createTextNode(topic.title));
      legend.append(item);
    }

    for (const edge of graph.edges) {
      const person = g.byPerson.get(edge.source), topic = g.byTopic.get(edge.target);
      const path = svgNode("path", {fill: "none", stroke: topic.color,
        "stroke-width": clamp(.9 + edge.weight * .18, 1.2, 5.2)});
      person.edges.push({path, topic});
      layers[1].append(path);
    }

    for (const [index, person] of g.people.entries()) {
      const {radius: r, id, color: tint, author} = person;
      const group = person.element = svgNode("g", {class: "cluster-person", role: "button", tabindex: 0,
        "data-graph-person": id, "aria-label": `${author}，${person.total_messages} 条消息`});
      person.ring = svgNode("circle", {class: "cluster-overlap", r: r + 4.5});
      group.append(person.ring, svgNode("circle", {r, fill: tint, stroke: "var(--graph-card)", "stroke-width": 2.5}),
        svgNode("text", {class: "cluster-initial", dy: ".35em", "text-anchor": "middle", "font-size": r * .84,
          "font-weight": 700}, initial(author)));
      const url = avatarUrl(person.avatar);
      if (url) {
        const clipId = clipPrefix + index;
        const clip = svgNode("clipPath", {id: clipId});
        clip.append(svgNode("circle", {r: r - 1}));
        defs.append(clip);
        const image = svgNode("image", {x: -r, y: -r, width: r * 2, height: r * 2,
          "clip-path": `url(#${clipId})`, preserveAspectRatio: "xMidYMid slice", "pointer-events": "none"});
        image.addEventListener("error", () => image.remove(), {once: true});
        image.setAttribute("href", url);
        group.append(image);
      }
      const count = String(person.total_messages), bw = Math.max(18, count.length * 6.4 + 8);
      const bx = r * .71, by = -r * .74;
      group.append(svgNode("rect", {x: bx - bw / 2, y: by - 8, width: bw, height: 16, rx: 8,
        fill: "var(--graph-card)", stroke: tint, "stroke-width": 1.3}),
      svgNode("text", {x: bx, y: by + 3, "text-anchor": "middle", "font-size": 9, "font-weight": 700}, count),
      svgNode("text", {y: r + 14, "text-anchor": "middle", "font-size": 11, "font-weight": 600}, titleText(author, 7)));
      group.onclick = event => { if (event.detail === 0) toggle("person", id); };
      bindKey(group, () => toggle("person", id));
      layers[3].append(group);
      movePerson(person);
    }

    function bindKey(el, action) {
      el.onkeydown = event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        action();
      };
    }

    function movePerson(person) {
      const {x, y} = person;
      person.element.setAttribute("transform", `translate(${x},${y})`);
      for (const {path, topic} of person.edges) {
        const mx = (x + topic.lx) / 2 + (topic.ly - y) * .07;
        const my = (y + topic.ly) / 2 + (x - topic.lx) * .07;
        path.setAttribute("d", `M ${x} ${y} Q ${mx} ${my} ${topic.lx} ${topic.ly}`);
      }
    }

    function personLabel(person) {
      const label = node("span", "cluster-person-label");
      const avatar = node("span", "cluster-avatar", initial(person.author));
      avatar.style.backgroundColor = person.color;
      const url = avatarUrl(person.avatar);
      if (url) {
        const image = node("img");
        image.alt = "";
        image.addEventListener("error", () => image.remove(), {once: true});
        image.src = url;
        avatar.append(image);
      }
      label.append(avatar, richText("span", "", person.author));
      return label;
    }

    function inspectorItem(label, meta, selection) {
      const el = button("", () => select(selection), meta);
      el.className = "cluster-item";
      el.append(label, node("span", "", meta));
      return el;
    }

    function inspect() {
      const heading = node("h2", "", "图谱详情");
      const list = node("div", "cluster-list");
      if (!selected) {
        const stats = node("div", "cluster-stats");
        const {topic_count, people_count, overlap_people_count, tagged_messages,
          total_tagged_messages, total_topic_count} = graph.stats;
        for (const [label, value] of [["话题聚类", topic_count], ["跨话题发言人", `${overlap_people_count} / ${people_count}`],
          ["已打标消息", `${total_tagged_messages ?? tagged_messages} 条`], ["参与人数", people_count]]) {
          const box = node("div", "cluster-stat");
          box.append(node("span", "", label), node("b", "", value));
          stats.append(box);
        }
        for (const row of graph.people.slice(0, 6)) {
          const person = g.byPerson.get(row.id);
          list.append(inspectorItem(personLabel(person), `${person.total_messages} 条 · ${person.topics.length} 话题`,
            {kind: "person", id: person.id}));
        }
        const hidden = (total_tagged_messages ?? tagged_messages) - tagged_messages;
        const note = hidden > 0 ? [node("p", "",
          `图中展示 ${topic_count}/${total_topic_count} 个话题（${tagged_messages} 条消息），另有 ${hidden} 条消息归入了隐藏的话题。`)] : [];
        inspector.replaceChildren(heading, node("h3", "", "图谱概览"), stats, ...note, node("h3", "", "发言活跃榜"), list);
      } else if (selected.kind === "topic") {
        const topic = g.byTopic.get(selected.id);
        const participants = g.people.map(person => ({person, count: person.topics.find(row => row.topic_id === topic.id)?.count}))
          .filter(row => row.count).sort((a, b) => b.count - a.count);
        for (const {person, count} of participants) {
          list.append(inspectorItem(personLabel(person), `${count} 条${person.overlap ? " · 跨话题" : ""}`,
            {kind: "person", id: person.id}));
        }
        inspector.replaceChildren(heading, richText("h3", "", topic.title), node("p", "", `${timeRange(topic)} · ${topic.message_count} 条消息`),
          richText("p", "cluster-summary", topic.summary), node("h3", "", `参与发言人（${participants.length}）`), list);
      } else {
        const person = g.byPerson.get(selected.id);
        const name = node("h3");
        name.append(personLabel(person));
        for (const row of person.topics) {
          const topic = g.byTopic.get(row.topic_id);
          const label = node("span");
          label.append(dot(topic.color), richText("span", "", topic.title));
          list.append(inspectorItem(label, `${row.count} 条`, {kind: "topic", id: topic.id}));
        }
        inspector.replaceChildren(heading, name, node("p", "", `共发言 ${person.total_messages} 条 · 参与 ${person.topics.length} 个话题`),
          node("h3", "", "话题分布"), list);
      }
    }

    function highlight() {
      const selectedPerson = selected?.kind === "person" ? g.byPerson.get(selected.id) : null;
      for (const topic of g.topics) {
        const focused = selected?.kind === "topic" && selected.id === topic.id;
        const active = !selected || (selectedPerson ? selectedPerson.topics.some(row => row.topic_id === topic.id) : focused);
        topic.element.setAttribute("opacity", active ? 1 : .24);
        topic.element.setAttribute("aria-pressed", String(focused));
        topic.haloNode.setAttribute("r", focused ? topic.fullHalo : topic.halo);
        topic.haloNode.setAttribute("opacity", active ? 1 : .1);
        topic.haloNode.setAttribute("fill-opacity", focused ? .16 : baseFillOpacity);
        topic.haloNode.setAttribute("stroke-width", focused ? 3 : (g.topics.length <= 8 ? 2 : 1.5));
        topic.haloNode.setAttribute("stroke-opacity", focused ? .95 : baseStrokeOpacity);
        topic.haloNode.setAttribute("stroke-dasharray", focused ? "none" : "7 4");
      }
      for (const person of g.people) {
        const active = !selected || (selectedPerson ? selected.id === person.id : person.topics.some(row => row.topic_id === selected.id));
        person.element.setAttribute("opacity", active ? 1 : .25);
        person.element.setAttribute("aria-pressed", String(selectedPerson?.id === person.id));
        person.ring.setAttribute("visibility", showOverlap && person.overlap ? "visible" : "hidden");
        for (const {path, topic} of person.edges) {
          const edgeActive = active && (!selected || selectedPerson || topic.id === selected.id);
          path.setAttribute("stroke-opacity", edgeActive ? (selected ? .88 : (person.overlap && showOverlap ? baseEdgeOpacity + .12 : baseEdgeOpacity)) : .06);
        }
      }
    }

    function select(value) {
      const lookup = value?.kind === "topic" ? g.byTopic : g.byPerson;
      selected = value && lookup.has(value.id) ? value : null;
      highlight();
      inspect();
    }

    function toggle(kind, id) {
      select(selected?.kind === kind && selected.id === id ? null : {kind, id});
    }

    function updateViewBox() {
      svg.setAttribute("viewBox", `${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`);
    }

    function zoom(factor, point = {x: viewBox.x + viewBox.w / 2, y: viewBox.y + viewBox.h / 2}) {
      const width = clamp(viewBox.w / factor, originalBox.w / 8, originalBox.w * 1.6);
      factor = width / viewBox.w;
      viewBox = {x: point.x - (point.x - viewBox.x) * factor, y: point.y - (point.y - viewBox.y) * factor,
        w: width, h: viewBox.h * factor};
      updateViewBox();
    }

    function svgPoint(event, matrix = svg.getScreenCTM().inverse()) {
      return new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix);
    }

    svg.addEventListener("wheel", event => {
      event.preventDefault();
      zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, svgPoint(event));
    }, {passive: false});
    svg.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.target.closest("[data-graph-topic]") || pointer) return;
      const id = event.target.closest("[data-graph-person]")?.dataset.graphPerson;
      const person = g.byPerson.get(id);
      const inverse = svg.getScreenCTM().inverse();
      pointer = {id: event.pointerId, person, inverse, start: svgPoint(event, inverse),
        clientX: event.clientX, clientY: event.clientY, x: person?.x ?? viewBox.x, y: person?.y ?? viewBox.y, moved: false};
      svg.setPointerCapture(event.pointerId);
    });
    svg.addEventListener("pointermove", event => {
      if (pointer?.id !== event.pointerId) return;
      if (Math.hypot(event.clientX - pointer.clientX, event.clientY - pointer.clientY) > 4) pointer.moved = true;
      if (!pointer.moved) return;
      const {person, start, inverse, x, y} = pointer;
      const point = svgPoint(event, inverse), dx = point.x - start.x, dy = point.y - start.y;
      if (person) {
        const px = clamp(x + dx, person.radius + 12, g.width - person.radius - 12);
        const py = clamp(y + dy, person.radius + 12, g.height - person.radius - 25);
        if (g.topics.some(topic => hitsBadge(px, py, person.radius + 10, topic))) return;
        Object.assign(person, {x: px, y: py});
        movePerson(person);
      } else {
        Object.assign(viewBox, {x: x - dx, y: y - dy});
        updateViewBox();
      }
    });
    svg.addEventListener("pointerup", event => {
      if (pointer?.id !== event.pointerId) return;
      if (!pointer.moved) {
        if (pointer.person) toggle("person", pointer.person.id);
        else select(null);
      }
      pointer = null;
    });
    svg.addEventListener("lostpointercapture", () => { pointer = null; });
    svg.addEventListener("pointercancel", () => { pointer = null; });
    async function toDataUrl(url) {
      if (!url || url.startsWith("data:")) return url;
      try {
        const response = await fetch(url, {cache: "force-cache"});
        if (!response.ok) return null;
        const blob = await response.blob();
        return await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
      } catch {
        return null;
      }
    }

    async function buildStandaloneSvg() {
      const padX = 24, headerH = 54, legendPad = 14, rowH = 22;
      const exportW = Math.ceil(g.width + padX * 2);
      // Lay out legend items across rows
      const legendRows = [[]];
      let cursorX = 0;
      const maxRowW = exportW - padX * 2;
      for (const topic of g.topics) {
        const label = `${topic.title} (${topic.message_count})`;
        const itemW = Math.min(maxRowW, Array.from(label).length * 11 + 28);
        if (cursorX > 0 && cursorX + itemW > maxRowW) {
          legendRows.push([]);
          cursorX = 0;
        }
        legendRows.at(-1).push({color: topic.color, label, x: cursorX});
        cursorX += itemW;
      }
      const legendH = legendPad * 2 + legendRows.length * rowH;
      const exportH = Math.ceil(headerH + g.height + legendH);

      const out = svgNode("svg", {
        xmlns: "http://www.w3.org/2000/svg",
        "xmlns:xlink": "http://www.w3.org/1999/xlink",
        width: exportW, height: exportH,
        viewBox: `0 0 ${exportW} ${exportH}`,
      });
      out.append(svgNode("style", {}, `
        text { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; fill: #1a2233; }
        .cluster-initial { fill: #ffffff; }
        .cluster-overlap { fill: none; stroke: #ca840c; stroke-width: 2; stroke-dasharray: 3 2; }
      `));
      out.append(svgNode("rect", {x: 0, y: 0, width: exportW, height: exportH, fill: "#ffffff"}));
      // Header
      const heading = graph.chat?.name || "话题聚类关系图";
      const sub = `${graph.stats.range === "week" ? "按周" : "按天"} · ${dateLabel(graph.stats)} · ${graph.stats.topic_count} 个话题 · ${graph.stats.people_count} 位发言人 · ${graph.stats.overlap_people_count} 位跨话题重叠`;
      out.append(
        svgNode("text", {x: padX, y: 26, "font-size": 16, "font-weight": 700, fill: "#1a2233"}, heading),
        svgNode("text", {x: padX, y: 44, "font-size": 11.5, fill: "#637088"}, sub),
        svgNode("line", {x1: padX, y1: headerH - 1, x2: exportW - padX, y2: headerH - 1, stroke: "#e2e8f0", "stroke-width": 1}),
      );
      // Graph background & cloned content (clipped cleanly to the graph frame so halos never bleed over header/legend)
      out.append(svgNode("rect", {x: padX, y: headerH, width: g.width, height: g.height, rx: 10, fill: "#f8faff", stroke: "#dce4ef", "stroke-width": 1}));
      const clonedDefs = defs.cloneNode(true);
      const frameClipId = `cluster-export-frame-${++instance}`;
      const frameClip = svgNode("clipPath", {id: frameClipId});
      frameClip.append(svgNode("rect", {x: 0, y: 0, width: g.width, height: g.height, rx: 10}));
      clonedDefs.append(frameClip);
      out.append(clonedDefs);
      const body = svgNode("g", {transform: `translate(${padX},${headerH})`, "clip-path": `url(#${frameClipId})`});
      for (const layer of layers) body.append(layer.cloneNode(true));
      // Resolve CSS variables inline for standalone SVG/PNG viewers
      for (const el of body.querySelectorAll("[fill='var(--graph-card)']")) el.setAttribute("fill", "#ffffff");
      for (const el of body.querySelectorAll("[stroke='var(--graph-card)']")) el.setAttribute("stroke", "#ffffff");
      for (const badge of body.querySelectorAll("[data-graph-topic]")) {
        const topic = g.byTopic.get(badge.getAttribute("data-graph-topic"));
        if (topic) {
          for (const meta of badge.querySelectorAll(".cluster-topic-meta")) meta.setAttribute("fill", topic.color);
        }
      }
      // Inline avatar images as data URLs so exported SVG/PNG includes real Lark avatars
      const images = [...body.querySelectorAll("image")];
      const urlCache = new Map();
      await Promise.all(images.map(async image => {
        const href = image.getAttribute("href");
        if (!href) return;
        if (!urlCache.has(href)) urlCache.set(href, toDataUrl(href));
        const dataUrl = await urlCache.get(href);
        if (dataUrl) {
          image.setAttribute("href", dataUrl);
          image.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", dataUrl);
        } else {
          image.remove();
        }
      }));
      out.append(body);
      // Legend footer
      const legendY = headerH + g.height + legendPad;
      legendRows.forEach((row, rowIdx) => {
        const y = legendY + rowIdx * rowH + 12;
        for (const item of row) {
          out.append(
            svgNode("circle", {cx: padX + item.x + 5, cy: y - 3.5, r: 4.5, fill: item.color}),
            svgNode("text", {x: padX + item.x + 14, y, "font-size": 11, fill: "#334155"}, item.label),
          );
        }
      });
      return {svgText: new XMLSerializer().serializeToString(out), width: exportW, height: exportH};
    }

    async function exportSvgBlob() {
      const {svgText} = await buildStandaloneSvg();
      return new Blob([svgText], {type: "image/svg+xml;charset=utf-8"});
    }

    async function exportPngBlob(scale = 2) {
      const {svgText, width, height} = await buildStandaloneSvg();
      const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgText);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("png_render_failed"));
        el.src = url;
      });
      const canvasEl = document.createElement("canvas");
      canvasEl.width = Math.round(width * scale);
      canvasEl.height = Math.round(height * scale);
      const ctx = canvasEl.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvasEl.width, canvasEl.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      return await new Promise((resolve, reject) => {
        canvasEl.toBlob(result => result ? resolve(result) : reject(new Error("png_encode_failed")), "image/png");
      });
    }

    select(options.selection || null);
    return {select, setOverlap(value) { showOverlap = value; highlight(); }, selected: () => selected, exportSvgBlob, exportPngBlob};
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = node("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function mountOffline(root, {graph, avatars = {}}) {
    document.body.style.cssText = "margin:0;background:#f4f7fb;color:#1a2233;font:14px system-ui,sans-serif";
    root.style.cssText = "max-width:1120px;margin:0 auto;padding:16px";
    const title = node("h1", "", graph.chat?.name || "话题聚类关系图");
    title.style.cssText = "font-size:20px;margin:0 0 8px;display:flex;align-items:center;gap:8px";
    const chatAvatar = avatars[graph.chat?.avatar];
    if (chatAvatar) {
      const image = node("img");
      image.alt = "";
      image.style.cssText = "width:32px;height:32px;border-radius:8px;object-fit:cover";
      image.addEventListener("error", () => image.remove(), {once: true});
      image.src = chatAvatar;
      title.prepend(image);
    }
    const toolbar = node("div", "", `${graph.stats.range === "week" ? "按周" : "按天"} · ${dateLabel(graph.stats)} · 脚本直出 · 0 Token`);
    toolbar.style.cssText = "display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:12px;font-size:12px";
    const checkbox = node("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    const label = node("label");
    label.append(checkbox, document.createTextNode("高亮跨话题重叠人物"));
    const pngBtn = button("导出 PNG", async () => {
      pngBtn.disabled = true;
      try { downloadBlob(await renderer.exportPngBlob(), `persona-graph-${graph.stats.end_date}-${graph.stats.range}.png`); }
      finally { pngBtn.disabled = false; }
    });
    const svgBtn = button("导出 SVG", async () => {
      svgBtn.disabled = true;
      try { downloadBlob(await renderer.exportSvgBlob(), `persona-graph-${graph.stats.end_date}-${graph.stats.range}.svg`); }
      finally { svgBtn.disabled = false; }
    });
    for (const b of [pngBtn, svgBtn]) {
      b.style.cssText = "padding:4px 10px;border:1px solid #d0dae8;border-radius:6px;background:#fff;cursor:pointer;font:inherit";
    }
    toolbar.append(label, pngBtn, svgBtn);
    const canvas = node("div");
    root.replaceChildren(title, toolbar, canvas);
    const renderer = mount(canvas, graph, {avatarUrl: key => Object.hasOwn(avatars, key) ? avatars[key] : null});
    checkbox.onchange = () => renderer.setOverlap(checkbox.checked);
  }

  function offlineHtml(graph) {
    const payload = JSON.stringify({graph}).replaceAll("<", "\\u003c");
    const endScript = "<" + "/script>";
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<title>Persona 聚类关系图</title><main id="offline-graph"></main><script id="graph-data" type="application/json">${payload}${endScript}
<script>(${personaClusterGraph.toString()})().mountOffline(document.getElementById("offline-graph"),
JSON.parse(document.getElementById("graph-data").textContent));${endScript}</html>`;
  }

  return {mount, mountOffline, offlineHtml, topicColor, timeRange, dateLabel, initial};
}

const PersonaClusterGraph = personaClusterGraph();
