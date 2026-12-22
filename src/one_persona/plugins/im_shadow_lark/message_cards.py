"""Readable structure of the messenger's interactive cards for the dashboard."""
import json
from urllib.parse import urlsplit

import one_persona.plugins.im_shadow_lark.emoji as emoji


COLORS = frozenset({
    "blue", "wathet", "turquoise", "green", "lime", "yellow", "orange", "red", "carmine", "violet", "purple",
    "indigo", "grey", "neutral",
})
TEXT_BUDGET = 12_000
BLOCK_LIMIT = 240
DEPTH_LIMIT = 8
TABLE_ROWS = 30
TABLE_COLUMNS = 8
COLUMNS = 6


def visible_text(*values):
    return next((value.strip() for value in values if isinstance(value, str) and value.strip()), "")


def http_url(value):
    if not isinstance(value, str) or not value.startswith(("https://", "http://")) or len(value) > 4096:
        return ""
    try:
        target = urlsplit(value)
        return value if target.hostname and target.username is None else ""
    except ValueError:
        return ""


def properties(node):
    value = node.get("property") if isinstance(node, dict) else None
    return value if isinstance(value, dict) else {}


def items(value, limit=None):
    rows = [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []
    return rows[:limit] if limit is not None else rows


class CardReader:
    """Collects card text within a fixed budget so a large card cannot grow the dashboard payload."""

    def __init__(self):
        self.budget = TEXT_BUDGET
        self.count = 0

    def plain(self, node):
        if isinstance(node, str):
            return node
        if not isinstance(node, dict):
            return ""
        runs = []
        self.inline([node], runs)
        return "".join(run["text"] for run in runs).strip()

    def add(self, runs, text, style=None, color=None, url=""):
        if not isinstance(text, str) or not text or self.budget <= 0:
            return
        text = text[:self.budget]
        self.budget -= len(text)
        run = {"text": text}
        if style:
            run["style"] = style
        if color in COLORS:
            run["color"] = color
        if url:
            run["url"] = url
        runs.append(run)

    def inline(self, nodes, runs, style=None):
        for node in items(nodes):
            tag, prop = node.get("tag"), properties(node)
            if tag in ("plain_text", "lark_md", "text"):
                text_style = prop.get("textStyle") if isinstance(prop.get("textStyle"), dict) else {}
                bold = "bold" in text_style.get("attributes", ()) if isinstance(text_style.get("attributes"), list) else False
                self.add(runs, prop.get("content", node.get("content")), style or ("bold" if bold else None))
            elif tag == "text_tag":
                self.add(runs, self.plain(prop.get("text")), "tag", prop.get("color"))
            elif tag == "code_span":
                self.add(runs, prop.get("content"), "code")
            elif tag == "code_block":
                code = self.code_text(prop)
                if code:
                    if runs and not runs[-1]["text"].endswith("\n"):
                        self.add(runs, "\n")
                    self.add(runs, code, "code")
                    self.add(runs, "\n")
            elif tag == "heading":
                # A heading is a line of its own inside the surrounding markdown.
                if runs and not runs[-1]["text"].endswith("\n"):
                    self.add(runs, "\n")
                self.inline(prop.get("elements"), runs, "heading")
                self.add(runs, "\n")
            elif tag == "br":
                self.add(runs, "\n")
            elif tag == "at":
                name = visible_text(prop.get("userName"), prop.get("name"))
                self.add(runs, "@" + (name or ("所有人" if prop.get("userID") == "all" else "成员")), "at")
            elif tag in ("a", "link", "anchor"):
                url = http_url(prop.get("url") or prop.get("href"))
                label = self.plain({"tag": "markdown", "property": {"elements": prop.get("elements")}}) if prop.get(
                    "elements") else visible_text(prop.get("content"), prop.get("text"))
                self.add(runs, label or url, "link" if url else None, url=url)
            elif tag == "list":
                for index, item in enumerate(items(prop.get("items"))):
                    indent = "  " * min(int(item.get("level") or 0), 4) if type(item.get("level")) is int else ""
                    order = item.get("order") if type(item.get("order")) is int else index + 1
                    marker = f"{order}. " if item.get("type") == "ol" else "• "
                    self.add(runs, ("\n" if runs and not runs[-1]["text"].endswith("\n") else "") + indent + marker)
                    self.inline(item.get("elements"), runs, style)
                self.add(runs, "\n")
            elif tag in ("img", "image"):
                self.add(runs, "[图片]", "muted")
            elif tag == "emotion":
                key = prop.get("key")
                self.add(runs, f"[{emoji.label(key[:64])}]" if isinstance(key, str) and key else visible_text(prop.get("content")), None)
            else:
                nested = prop.get("elements") if isinstance(prop.get("elements"), list) else prop.get("text")
                if isinstance(nested, dict):
                    nested = [nested]
                if isinstance(nested, list):
                    self.inline(nested, runs, style)
                elif isinstance(prop.get("content"), str):
                    self.add(runs, prop["content"], style)

    @staticmethod
    def trim(runs):
        while runs and not runs[-1]["text"].strip() and "style" not in runs[-1]:
            runs.pop()
        while runs and not runs[0]["text"].strip() and "style" not in runs[0]:
            runs.pop(0)
        return runs

    def text_block(self, nodes, **extra):
        runs = self.trim(self.inline_runs(nodes))
        return {"type": "text", "runs": runs, **extra} if runs else None

    def inline_runs(self, nodes):
        runs = []
        self.inline(nodes, runs)
        return runs

    def button(self, prop):
        text = self.plain(prop.get("text")) or visible_text(prop.get("content"))
        url = ""
        for action in items(prop.get("actions")) + items(prop.get("behaviors")):
            target = action.get("action") if isinstance(action.get("action"), dict) else action
            url = http_url(target.get("url")) or http_url(target.get("default_url")) or http_url(target.get("pc_url"))
            if url:
                break
        multi = prop.get("multi_url") if isinstance(prop.get("multi_url"), dict) else {}
        url = url or http_url(prop.get("url")) or http_url(multi.get("url")) or http_url(multi.get("pc_url"))
        return {"text": text[:200], "url": url} if text else None

    def cell(self, data):
        if isinstance(data, (int, float)) and not isinstance(data, bool):
            return [{"text": str(data)}]
        if isinstance(data, str):
            runs = []
            self.add(runs, data)
            return runs
        if isinstance(data, dict):
            return self.trim(self.inline_runs([data]))
        runs = []
        for entry in data if isinstance(data, list) else ():
            if runs:
                self.add(runs, " ")
            if isinstance(entry, dict) and isinstance(entry.get("text"), str):
                self.add(runs, entry["text"], "tag", entry.get("color"))
            elif isinstance(entry, dict) and entry.get("tag"):
                runs.extend(self.inline_runs([entry]))
            elif isinstance(entry, (str, dict)):
                self.add(runs, "@成员", "at")
        return runs

    def table(self, prop):
        columns = items(prop.get("columns"), TABLE_COLUMNS)
        names = [column.get("name") for column in columns]
        header = [visible_text(column.get("displayName"), column.get("name"))[:80] for column in columns]
        rows = []
        for row in items(prop.get("rows"), TABLE_ROWS):
            cells = []
            for name in names:
                value = row.get(name)
                cells.append(self.cell(value.get("data") if isinstance(value, dict) and "data" in value else value))
            rows.append(cells)
        return {"type": "table", "header": header, "rows": rows} if header and rows else None

    def code_text(self, prop):
        if isinstance(prop.get("code"), str) and prop["code"].strip():
            return prop["code"].strip("\n")
        if isinstance(prop.get("content"), str) and prop["content"].strip():
            return prop["content"].strip("\n")
        if isinstance(prop.get("elements"), list):
            return self.plain({"tag": "markdown", "property": {"elements": prop["elements"]}})
        return ""

    def blocks(self, nodes, depth=0):
        result = []
        for node in items(nodes):
            if self.count >= BLOCK_LIMIT or depth > DEPTH_LIMIT or self.budget <= 0:
                break
            self.count += 1
            tag, prop = node.get("tag"), properties(node)
            block = None
            if tag == "column_set":
                columns = [self.blocks(properties(column).get("elements"), depth + 1)
                           for column in items(prop.get("columns"), COLUMNS)]
                columns = [column for column in columns if column]
                block = {"type": "columns", "columns": columns} if columns else None
            elif tag in ("column", "form", "interactive_container", "body", "container"):
                result.extend(self.blocks(prop.get("elements"), depth + 1))
            elif tag == "hr":
                block = {"type": "hr"}
            elif tag in ("button", "action"):
                buttons = [self.button(properties(entry)) for entry in items(prop.get("actions"))] if tag == "action" \
                    else [self.button(prop)]
                buttons = [button for button in buttons if button]
                if buttons and result and result[-1]["type"] == "actions":
                    result[-1]["buttons"].extend(buttons)
                elif buttons:
                    block = {"type": "actions", "buttons": buttons}
            elif tag == "table":
                block = self.table(prop)
            elif tag == "collapsible_panel":
                header = properties(prop.get("header")) or (prop.get("header") if isinstance(prop.get("header"), dict) else {})
                title = self.trim(self.inline_runs([header.get("title")])) if isinstance(header.get("title"), dict) else []
                inner = self.blocks(prop.get("elements"), depth + 1)
                block = {"type": "panel", "title": title, "blocks": inner} if inner or title else None
            elif tag in ("img", "image", "img_combination", "custom_image"):
                block = {"type": "placeholder", "text": "图片"}
            elif tag == "chart":
                block = {"type": "placeholder", "text": "图表"}
            elif tag == "code_block":
                code = self.code_text(prop)
                if code:
                    code = code[:self.budget]
                    self.budget -= len(code)
                    language = visible_text(prop.get("language"))[:40]
                    block = {"type": "code", "text": code, **({"language": language} if language else {})}
            elif tag == "div":
                nodes = [prop["text"]] if isinstance(prop.get("text"), dict) else []
                for field in items(prop.get("fields")):
                    if isinstance(field.get("text"), dict):
                        nodes += [{"tag": "br"}, field["text"]]
                block = self.text_block(nodes)
            elif tag in ("markdown", "note", "plain_text", "lark_md", "text"):
                nested = prop.get("elements") if isinstance(prop.get("elements"), list) else None
                block = self.text_block(nested if nested is not None else [node], **({"note": True} if tag == "note" else {}))
            elif isinstance(prop.get("elements"), list):
                result.extend(self.blocks(prop["elements"], depth + 1))
            if block is not None:
                result.append(block)
        return result


def card_view(content):
    """Return a bounded, render-ready description of a type 13 card message, or None."""
    card = content.get("cardContent") if isinstance(content, dict) else None
    if not isinstance(card, dict):
        return None
    reader = CardReader()
    try:
        body = json.loads(card["jsonBody"]) if isinstance(card.get("jsonBody"), str) else None
    except ValueError:
        body = None
    if not isinstance(body, dict):
        richtext = card.get("richtext") if isinstance(card.get("richtext"), dict) else {}
        text = visible_text(richtext.get("innerText"))[:TEXT_BUDGET]
        return {"label": "卡片", "title": "", "blocks": [{"type": "text", "runs": [{"text": text}]}] if text else []}
    header = body.get("header") if isinstance(body.get("header"), dict) else {}
    head = properties(header) or header
    config = body.get("config") if isinstance(body.get("config"), dict) else {}
    summary = config.get("summary") if isinstance(config.get("summary"), dict) else {}
    tags = []
    for entry in items(head.get("textTagList"), 6):
        prop = properties(entry)
        text = reader.plain(prop.get("text"))
        if text:
            tags.append({"text": text[:60], **({"color": prop["color"]} if prop.get("color") in COLORS else {})})
    root = body.get("newBody") if isinstance(body.get("newBody"), dict) else body.get("body")
    root = root if isinstance(root, dict) else {}
    elements = properties(root).get("elements") if "property" in root else root.get("elements")
    template = head.get("template")
    return {
        "label": "卡片",
        "title": reader.plain(head.get("title"))[:300],
        "subtitle": reader.plain(head.get("subtitle"))[:300],
        "template": template if template in COLORS else None,
        "tags": tags,
        "summary": visible_text(summary.get("content"))[:300],
        "blocks": reader.blocks(elements),
    }


def _collect_card_block_lines(blocks, lines):
    for block in blocks or ():
        if not isinstance(block, dict):
            continue
        kind = block.get("type")
        if kind == "text":
            rendered = "".join(
                run.get("text", "") for run in (block.get("runs") or ()) if isinstance(run, dict)
            ).strip()
            if rendered:
                lines.append(rendered)
        elif kind == "code":
            code = (block.get("text") or "").strip("\n")
            if code:
                lang = (block.get("language") or "").strip()
                lines.append(f"```{lang}\n{code}\n```")
        elif kind == "columns":
            for column in block.get("columns") or ():
                _collect_card_block_lines(column, lines)
        elif kind == "table":
            header = [str(cell).strip() for cell in (block.get("header") or ()) if str(cell).strip()]
            if header:
                lines.append(" | ".join(header))
            for row in block.get("rows") or ():
                cells = [
                    "".join(run.get("text", "") for run in cell if isinstance(run, dict)).strip()
                    for cell in (row or ()) if isinstance(cell, list)
                ]
                if any(cells):
                    lines.append(" | ".join(cells))
        elif kind == "panel":
            title = "".join(
                run.get("text", "") for run in (block.get("title") or ()) if isinstance(run, dict)
            ).strip()
            if title:
                lines.append(title)
            _collect_card_block_lines(block.get("blocks"), lines)
        elif kind == "actions":
            labels = []
            for button in block.get("buttons") or ():
                if not isinstance(button, dict):
                    continue
                text = (button.get("text") or "").strip()
                url = (button.get("url") or "").strip()
                if text and url:
                    labels.append(f"{text} ({url})")
                elif text or url:
                    labels.append(text or url)
            if labels:
                lines.append(" / ".join(labels))


def card_text(card, *, limit=8000):
    """Convert a card_view() dict into complete readable plain text for search, Agent analysis, and AMA."""
    if not isinstance(card, dict):
        return ""
    body_lines = []
    _collect_card_block_lines(card.get("blocks"), body_lines)
    if not body_lines:
        return (visible_text(card.get("summary"), card.get("title")) or "卡片消息")[:limit]
    parts = []
    title = visible_text(card.get("title"))
    subtitle = visible_text(card.get("subtitle"))
    if title:
        header = f"{title} — {subtitle}" if subtitle and subtitle not in title else title
        parts.append(header)
    elif subtitle:
        parts.append(subtitle)
    for line in body_lines:
        if parts and line == parts[0]:
            continue
        parts.append(line)
    return "\n".join(parts)[:limit]
