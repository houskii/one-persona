//! Structured interactive message card parsing, ported from the legacy
//! `im_shadow_lark/message_cards.py` (`card_view` / `card_text`).
//!
//! The messenger's type-13 card message carries a `cardContent.jsonBody` JSON
//! document. This module turns it into a bounded, render-ready description:
//!
//! - global limits: `TEXT_BUDGET = 12_000` chars, `BLOCK_LIMIT = 240` blocks,
//!   `DEPTH_LIMIT = 8` nesting levels, `TABLE_ROWS = 30`, `TABLE_COLUMNS = 8`,
//!   `COLUMNS = 6`;
//! - URLs are only accepted when they are `http://` or `https://`, have a
//!   non-empty host, no credentials and length ≤ 4096 (`javascript:`, `data:`,
//!   `file:` etc. are rejected);
//! - the result is a plain JSON object stored under `ext.lark.card`;
//! - `card_text` synthesizes the readable plain-text fallback for `content.text`.

use serde_json::{json, Map, Value};

use crate::emoji;

pub const COLORS: &[&str] = &[
    "blue", "wathet", "turquoise", "green", "lime", "yellow", "orange", "red", "carmine", "violet",
    "purple", "indigo", "grey", "neutral",
];
pub const TEXT_BUDGET: usize = 12_000;
pub const BLOCK_LIMIT: usize = 240;
pub const DEPTH_LIMIT: usize = 8;
pub const TABLE_ROWS: usize = 30;
pub const TABLE_COLUMNS: usize = 8;
pub const COLUMNS: usize = 6;
/// Maximum number of buttons emitted in a single action block (and therefore
/// in the whole rendered card). P0-2: a malicious card with thousands of
/// buttons must never be able to push the JSON-RPC response over the 4 MiB
/// NDJSON frame limit.
pub const MAX_BUTTONS_PER_BLOCK: usize = 24;

fn is_color(c: Option<&str>) -> bool {
    matches!(c, Some(c) if COLORS.contains(&c))
}

/// First non-empty trimmed string among `values` (`visible_text`).
fn visible_text(values: &[Option<&str>]) -> String {
    for v in values {
        if let Some(s) = v {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

/// Validate an `http://` / `https://` URL with a non-empty host, no
/// credentials, and length ≤ 4096. Returns the original string when valid.
///
/// Mirrors `message_cards.http_url` + `urlsplit(...).hostname` semantics and
/// rejects `javascript:`, `data:`, `file:`, control characters and
/// userinfo (`user@host`).
pub fn http_url(value: Option<&str>) -> String {
    let Some(raw) = value else { return String::new() };
    if raw.len() > 4096 {
        return String::new();
    }
    let rest = if let Some(r) = raw.strip_prefix("https://") {
        r
    } else if let Some(r) = raw.strip_prefix("http://") {
        r
    } else {
        return String::new();
    };
    // Reject control characters / whitespace (browser scheme-smuggling tricks).
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return String::new();
    }
    // Authority ends at the first `/`, `?` or `#`.
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        return String::new();
    }
    // Credentials (`user:pass@host`) are rejected.
    if authority.contains('@') {
        return String::new();
    }
    // Strip IPv6 brackets before looking at `:` port.
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        match stripped.split_once(']') {
            Some((h, _)) => h,
            None => return String::new(),
        }
    } else {
        authority.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return String::new();
    }
    raw.to_string()
}

fn properties(node: &Value) -> &Value {
    node.get("property").filter(|v| v.is_object()).unwrap_or(&Value::Null)
}

fn items_limited(value: Option<&Value>, limit: Option<usize>) -> Vec<&Value> {
    let mut rows: Vec<&Value> = match value {
        Some(Value::Array(arr)) => arr.iter().filter(|v| v.is_object()).collect(),
        _ => Vec::new(),
    };
    if let Some(limit) = limit {
        rows.truncate(limit);
    }
    rows
}

fn opt_str<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a str> {
    v.and_then(|o| o.get(key)).and_then(|x| x.as_str())
}

/// A text run inside a card block: `{text, style?, color?, url?}`.
#[derive(Debug, Clone)]
pub struct CardRun {
    pub text: String,
    pub style: Option<String>,
    pub color: Option<String>,
    pub url: Option<String>,
}

impl CardRun {
    fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("text".into(), json!(self.text));
        if let Some(style) = &self.style {
            if !style.is_empty() {
                obj.insert("style".into(), json!(style));
            }
        }
        if let Some(color) = &self.color {
            obj.insert("color".into(), json!(color));
        }
        if let Some(url) = &self.url {
            if !url.is_empty() {
                obj.insert("url".into(), json!(url));
            }
        }
        Value::Object(obj)
    }
}

struct CardReader {
    budget: usize,
    count: usize,
}

impl CardReader {
    fn new() -> Self {
        Self { budget: TEXT_BUDGET, count: 0 }
    }

    fn add(
        &mut self,
        runs: &mut Vec<CardRun>,
        text: Option<&str>,
        style: Option<&str>,
        color: Option<&str>,
        url: &str,
    ) {
        let Some(text) = text else { return };
        if text.is_empty() || self.budget == 0 {
            return;
        }
        // Truncate on a char boundary to at most `budget` chars.
        let take: String = text.chars().take(self.budget).collect();
        if take.is_empty() {
            return;
        }
        self.budget = self.budget.saturating_sub(take.chars().count());
        runs.push(CardRun {
            text: take,
            style: style.filter(|s| !s.is_empty()).map(str::to_string),
            color: color.filter(|c| is_color(Some(c))).map(str::to_string),
            url: if url.is_empty() { None } else { Some(url.to_string()) },
        });
    }

    /// Flatten a node into plain text (`CardReader.plain`).
    fn plain(&mut self, node: &Value) -> String {
        match node {
            Value::String(s) => s.clone(),
            Value::Object(_) => {
                let mut runs = Vec::new();
                self.inline(&[node.clone()], &mut runs, None);
                runs.iter().map(|r| r.text.as_str()).collect::<String>().trim().to_string()
            }
            _ => String::new(),
        }
    }

    /// Collect inline runs from `nodes` (`CardReader.inline`).
    fn inline(&mut self, nodes: &[Value], runs: &mut Vec<CardRun>, style: Option<&str>) {
        // Work over a list of JSON object values (owned clones are fine at this
        // bounded size). We keep the signature with `&[Value]` for callers.
        let rows: Vec<&Value> = nodes.iter().filter(|v| v.is_object()).collect();
        for node in rows {
            let tag = node.get("tag").and_then(|v| v.as_str()).unwrap_or("");
            let prop = properties(node);
            match tag {
                "plain_text" | "lark_md" | "text" => {
                    let text_style = prop.get("textStyle").filter(|v| v.is_object());
                    let bold = text_style
                        .and_then(|ts| ts.get("attributes"))
                        .and_then(|a| a.as_array())
                        .map(|arr| arr.iter().any(|x| x.as_str() == Some("bold")))
                        .unwrap_or(false);
                    let content = prop.get("content").and_then(|v| v.as_str()).or_else(|| node.get("content").and_then(|v| v.as_str()));
                    let applied = style.map(str::to_string).or_else(|| if bold { Some("bold".to_string()) } else { None });
                    self.add(runs, content, applied.as_deref(), None, "");
                }
                "text_tag" => {
                    let text = prop.get("text").cloned().unwrap_or(Value::Null);
                    let plain = self.plain(&text);
                    let color = prop.get("color").and_then(|v| v.as_str());
                    self.add(runs, Some(&plain), Some("tag"), color, "");
                }
                "code_span" => {
                    let content = prop.get("content").and_then(|v| v.as_str());
                    self.add(runs, content, Some("code"), None, "");
                }
                "code_block" => {
                    let code = self.code_text(prop);
                    if !code.is_empty() {
                        if runs.last().map(|r| !r.text.ends_with('\n')).unwrap_or(false) {
                            self.add(runs, Some("\n"), None, None, "");
                        }
                        self.add(runs, Some(&code), Some("code"), None, "");
                        self.add(runs, Some("\n"), None, None, "");
                    }
                }
                "heading" => {
                    // A heading is a line of its own inside the surrounding markdown.
                    if runs.last().map(|r| !r.text.ends_with('\n')).unwrap_or(false) {
                        self.add(runs, Some("\n"), None, None, "");
                    }
                    let elements = prop.get("elements").cloned().unwrap_or(Value::Null);
                    let elements_vec: Vec<Value> = elements
                        .as_array()
                        .map(|a| a.iter().filter(|v| v.is_object()).cloned().collect())
                        .unwrap_or_default();
                    self.inline(&elements_vec, runs, Some("heading"));
                    self.add(runs, Some("\n"), None, None, "");
                }
                "br" => {
                    self.add(runs, Some("\n"), None, None, "");
                }
                "at" => {
                    let user_name = prop.get("userName").and_then(|v| v.as_str());
                    let name = prop.get("name").and_then(|v| v.as_str());
                    let visible = visible_text(&[user_name, name]);
                    let who = if !visible.is_empty() {
                        visible
                    } else if prop.get("userID").and_then(|v| v.as_str()) == Some("all") {
                        "所有人".to_string()
                    } else {
                        "成员".to_string()
                    };
                    self.add(runs, Some(&format!("@{who}")), Some("at"), None, "");
                }
                "a" | "link" | "anchor" => {
                    let url = http_url(
                        prop.get("url")
                            .and_then(|v| v.as_str())
                            .or_else(|| prop.get("href").and_then(|v| v.as_str())),
                    );
                    let label = if prop.get("elements").is_some() {
                        self.plain(&json!({"tag": "markdown", "property": {"elements": prop.get("elements")}}))
                    } else {
                        visible_text(&[opt_str(Some(prop), "content"), opt_str(Some(prop), "text")])
                    };
                    let label = if !label.is_empty() { label } else { url.clone() };
                    let style_for_link = if url.is_empty() { None } else { Some("link") };
                    self.add(runs, Some(&label), style_for_link, None, &url);
                }
                "list" => {
                    let list_items = items_limited(prop.get("items"), None);
                    for (index, item) in list_items.into_iter().enumerate() {
                        let level = item.get("level").and_then(|v| v.as_i64()).unwrap_or(0).clamp(0, 4) as usize;
                        // Python builds indent only when `level` is an int; absent → "".
                        let indent = if item.get("level").map(|v| v.is_i64() || v.is_u64()).unwrap_or(false) {
                            "  ".repeat(level)
                        } else {
                            String::new()
                        };
                        let order = item.get("order").and_then(|v| v.as_i64()).unwrap_or(index as i64 + 1);
                        let marker = if item.get("type").and_then(|v| v.as_str()) == Some("ol") {
                            format!("{order}. ")
                        } else {
                            "• ".to_string()
                        };
                        let lead = if runs.last().map(|r| !r.text.ends_with('\n')).unwrap_or(false) { "\n" } else { "" };
                        self.add(runs, Some(&format!("{lead}{indent}{marker}")), None, None, "");
                        let elements = item.get("elements").cloned().unwrap_or(Value::Null);
                        let vec: Vec<Value> = elements
                            .as_array()
                            .map(|a| a.iter().filter(|v| v.is_object()).cloned().collect())
                            .unwrap_or_default();
                        self.inline(&vec, runs, style);
                    }
                    self.add(runs, Some("\n"), None, None, "");
                }
                "img" | "image" => {
                    self.add(runs, Some("[图片]"), Some("muted"), None, "");
                }
                "emotion" => {
                    let key = prop.get("key").and_then(|v| v.as_str());
                    let text = match key {
                        Some(k) if !k.is_empty() => format!("[{}]", emoji::label_prefix(k)),
                        _ => visible_text(&[opt_str(Some(prop), "content")]),
                    };
                    self.add(runs, Some(&text), None, None, "");
                }
                _ => {
                    // Unknown / container node: recurse into `elements` or emit `content`.
                    let nested_elems = prop.get("elements").and_then(|v| v.as_array());
                    if let Some(arr) = nested_elems {
                        let vec: Vec<Value> = arr.iter().filter(|v| v.is_object()).cloned().collect();
                        self.inline(&vec, runs, style);
                    } else if let Some(text_val) = prop.get("text") {
                        match text_val {
                            Value::Object(_) => {
                                self.inline(&[text_val.clone()], runs, style);
                            }
                            Value::Array(arr) => {
                                let vec: Vec<Value> = arr.iter().filter(|v| v.is_object()).cloned().collect();
                                self.inline(&vec, runs, style);
                            }
                            _ => {}
                        }
                    } else if let Some(content) = prop.get("content").and_then(|v| v.as_str()) {
                        self.add(runs, Some(content), style, None, "");
                    }
                }
            }
        }
    }

    fn inline_runs(&mut self, nodes: &[Value]) -> Vec<CardRun> {
        let mut runs = Vec::new();
        self.inline(nodes, &mut runs, None);
        runs
    }

    fn trim(mut runs: Vec<CardRun>) -> Vec<CardRun> {
        while let Some(last) = runs.last() {
            if last.text.trim().is_empty() && last.style.is_none() {
                runs.pop();
            } else {
                break;
            }
        }
        while let Some(first) = runs.first() {
            if first.text.trim().is_empty() && first.style.is_none() {
                runs.remove(0);
            } else {
                break;
            }
        }
        runs
    }

    fn text_block(&mut self, nodes: &[Value], note: bool) -> Option<Value> {
        let runs = Self::trim(self.inline_runs(nodes));
        if runs.is_empty() {
            return None;
        }
        let mut obj = Map::new();
        obj.insert("type".into(), json!("text"));
        obj.insert("runs".into(), Value::Array(runs.iter().map(|r| r.to_json()).collect()));
        if note {
            obj.insert("note".into(), json!(true));
        }
        Some(Value::Object(obj))
    }

    fn button(&mut self, prop: &Value) -> Option<Value> {
        // Every button consumes text budget (text + url length) so a card can
        // never exceed TEXT_BUDGET characters of rendered button content.
        if self.budget == 0 {
            return None;
        }
        let text = {
            let t = self.plain(prop.get("text").unwrap_or(&Value::Null));
            if !t.is_empty() {
                t
            } else {
                visible_text(&[opt_str(Some(prop), "content")])
            }
        };
        let mut url = String::new();
        let actions = items_limited(prop.get("actions"), None)
            .into_iter()
            .chain(items_limited(prop.get("behaviors"), None))
            .collect::<Vec<_>>();
        for action in actions {
            let target = action.get("action").filter(|v| v.is_object()).unwrap_or(action);
            url = http_url(opt_str(Some(target), "url"));
            if url.is_empty() {
                url = http_url(opt_str(Some(target), "default_url"));
            }
            if url.is_empty() {
                url = http_url(opt_str(Some(target), "pc_url"));
            }
            if !url.is_empty() {
                break;
            }
        }
        if url.is_empty() {
            let multi = prop.get("multi_url").filter(|v| v.is_object());
            url = http_url(opt_str(Some(prop), "url"));
            if url.is_empty() {
                url = http_url(opt_str(multi, "url"));
            }
            if url.is_empty() {
                url = http_url(opt_str(multi, "pc_url"));
            }
        }
        if text.is_empty() {
            return None;
        }
        // Charge budget for the button text + url length. The text is capped
        // at 200 chars AND at the remaining budget; if nothing is left, the
        // button is dropped (stops once `budget == 0`).
        let text_len = text.chars().count();
        let url_len = url.chars().count();
        if self.budget <= text_len + url_len {
            self.budget = 0;
            return None;
        }
        self.budget = self.budget.saturating_sub(text_len + url_len);
        let truncated: String = text.chars().take(200).collect();
        Some(json!({"text": truncated, "url": url}))
    }

    fn cell(&mut self, data: &Value) -> Vec<CardRun> {
        match data {
            Value::Number(n) if !n.is_f64() || n.as_f64().map(|f| f.is_finite()).unwrap_or(false) => {
                let mut runs = Vec::new();
                self.add(&mut runs, Some(&n.to_string()), None, None, "");
                runs
            }
            Value::String(s) => {
                let mut runs = Vec::new();
                self.add(&mut runs, Some(s), None, None, "");
                runs
            }
            Value::Object(_) => Self::trim(self.inline_runs(&[data.clone()])),
            Value::Array(arr) => {
                let mut runs = Vec::new();
                for entry in arr {
                    if !runs.is_empty() {
                        self.add(&mut runs, Some(" "), None, None, "");
                    }
                    if entry.is_object() {
                        if let Some(text) = entry.get("text").and_then(|v| v.as_str()) {
                            let color = entry.get("color").and_then(|v| v.as_str());
                            self.add(&mut runs, Some(text), Some("tag"), color, "");
                        } else if entry.get("tag").is_some() {
                            let extra = self.inline_runs(&[entry.clone()]);
                            runs.extend(extra);
                        } else {
                            self.add(&mut runs, Some("@成员"), Some("at"), None, "");
                        }
                    } else if entry.is_string() {
                        self.add(&mut runs, Some("@成员"), Some("at"), None, "");
                    }
                }
                runs
            }
            _ => Vec::new(),
        }
    }

    fn table(&mut self, prop: &Value) -> Option<Value> {
        let columns = items_limited(prop.get("columns"), Some(TABLE_COLUMNS));
        if columns.is_empty() {
            return None;
        }
        let names: Vec<&str> = columns.iter().map(|c| opt_str(Some(*c), "name").unwrap_or("")).collect();
        let header: Vec<String> = columns
            .iter()
            .map(|c| {
                let display = opt_str(Some(*c), "displayName");
                let name = opt_str(Some(*c), "name");
                let v = visible_text(&[display, name]);
                v.chars().take(80).collect()
            })
            .collect();
        let row_nodes = items_limited(prop.get("rows"), Some(TABLE_ROWS));
        if row_nodes.is_empty() {
            return None;
        }
        let mut rows: Vec<Value> = Vec::new();
        for row in row_nodes {
            let mut cells: Vec<Value> = Vec::new();
            for name in &names {
                let value = row.get(*name).cloned().unwrap_or(Value::Null);
                let data = if value.is_object() && value.get("data").is_some() {
                    value.get("data").cloned().unwrap_or(Value::Null)
                } else {
                    value
                };
                let runs = self.cell(&data);
                cells.push(Value::Array(runs.iter().map(|r| r.to_json()).collect()));
            }
            rows.push(Value::Array(cells));
        }
        if header.is_empty() || rows.is_empty() {
            return None;
        }
        Some(json!({"type": "table", "header": header, "rows": rows}))
    }

    fn code_text(&mut self, prop: &Value) -> String {
        if let Some(code) = prop.get("code").and_then(|v| v.as_str()) {
            if !code.trim().is_empty() {
                return code.trim_matches('\n').to_string();
            }
        }
        if let Some(content) = prop.get("content").and_then(|v| v.as_str()) {
            if !content.trim().is_empty() {
                return content.trim_matches('\n').to_string();
            }
        }
        if let Some(elements) = prop.get("elements").filter(|v| v.is_array()) {
            return self.plain(&json!({"tag": "markdown", "property": {"elements": elements}}));
        }
        String::new()
    }

    fn blocks(&mut self, nodes: &Value, depth: usize) -> Vec<Value> {
        let mut result: Vec<Value> = Vec::new();
        let rows = items_limited(Some(nodes), None);
        for node in rows {
            if self.count >= BLOCK_LIMIT || depth > DEPTH_LIMIT || self.budget == 0 {
                break;
            }
            self.count += 1;
            let tag = node.get("tag").and_then(|v| v.as_str()).unwrap_or("");
            let prop = properties(node);
            let mut block: Option<Value> = None;
            match tag {
                "column_set" => {
                    let cols = items_limited(prop.get("columns"), Some(COLUMNS));
                    let mut columns: Vec<Value> = Vec::new();
                    for column in cols {
                        let elements = properties(column).get("elements").cloned().unwrap_or(Value::Null);
                        let inner = self.blocks(&elements, depth + 1);
                        if !inner.is_empty() {
                            columns.push(Value::Array(inner));
                        }
                    }
                    if !columns.is_empty() {
                        block = Some(json!({"type": "columns", "columns": columns}));
                    }
                }
                "column" | "form" | "interactive_container" | "body" | "container" => {
                    let elements = prop.get("elements").cloned().unwrap_or(Value::Null);
                    result.extend(self.blocks(&elements, depth + 1));
                }
                "hr" => {
                    block = Some(json!({"type": "hr"}));
                }
                "button" | "action" => {
                    let mut buttons: Vec<Value> = Vec::new();
                    if tag == "action" {
                        for entry in items_limited(prop.get("actions"), None) {
                            if buttons.len() >= MAX_BUTTONS_PER_BLOCK || self.budget == 0 {
                                break;
                            }
                            if let Some(b) = self.button(properties(entry)) {
                                buttons.push(b);
                            }
                        }
                    } else if let Some(b) = self.button(prop) {
                        buttons.push(b);
                    }
                    if !buttons.is_empty() {
                        let merge_into_last = result
                            .last()
                            .map(|last| last.get("type").and_then(|v| v.as_str()) == Some("actions"))
                            .unwrap_or(false);
                        if merge_into_last {
                            if let Some(last) = result.last_mut() {
                                if let Some(Value::Array(existing)) = last.get_mut("buttons") {
                                    // Cap merged buttons too: never exceed
                                    // MAX_BUTTONS_PER_BLOCK per action block.
                                    let remaining = MAX_BUTTONS_PER_BLOCK.saturating_sub(existing.len());
                                    existing.extend(buttons.into_iter().take(remaining));
                                }
                            }
                        } else {
                            block = Some(json!({"type": "actions", "buttons": buttons}));
                        }
                    }
                }
                "table" => {
                    block = self.table(prop);
                }
                "collapsible_panel" => {
                    let header = prop
                        .get("header")
                        .filter(|v| v.is_object())
                        .cloned()
                        .or_else(|| {
                            prop.get("header")
                                .and_then(|h| h.get("property"))
                                .filter(|v| v.is_object())
                                .cloned()
                        })
                        .unwrap_or(Value::Null);
                    let title = if header.get("title").map(|t| t.is_object()).unwrap_or(false) {
                        let title_node = header.get("title").cloned().unwrap_or(Value::Null);
                        Self::trim(self.inline_runs(&[title_node]))
                    } else {
                        Vec::new()
                    };
                    let elements = prop.get("elements").cloned().unwrap_or(Value::Null);
                    let inner = self.blocks(&elements, depth + 1);
                    if !inner.is_empty() || !title.is_empty() {
                        block = Some(json!({
                            "type": "panel",
                            "title": title.iter().map(|r| r.to_json()).collect::<Vec<_>>(),
                            "blocks": inner,
                        }));
                    }
                }
                "img" | "image" | "img_combination" | "custom_image" => {
                    block = Some(json!({"type": "placeholder", "text": "图片"}));
                }
                "chart" => {
                    block = Some(json!({"type": "placeholder", "text": "图表"}));
                }
                "code_block" => {
                    let code = self.code_text(prop);
                    if !code.is_empty() {
                        let code: String = code.chars().take(self.budget).collect();
                        self.budget = self.budget.saturating_sub(code.chars().count());
                        let language = opt_str(Some(prop), "language").unwrap_or("").trim();
                        let language: String = language.chars().take(40).collect();
                        let mut obj = Map::new();
                        obj.insert("type".into(), json!("code"));
                        obj.insert("text".into(), json!(code));
                        if !language.is_empty() {
                            obj.insert("language".into(), json!(language));
                        }
                        block = Some(Value::Object(obj));
                    }
                }
                "div" => {
                    let mut nodes_vec: Vec<Value> = Vec::new();
                    if let Some(text) = prop.get("text").filter(|t| t.is_object()) {
                        nodes_vec.push(text.clone());
                    }
                    for field in items_limited(prop.get("fields"), None) {
                        if let Some(text) = field.get("text").filter(|t| t.is_object()) {
                            nodes_vec.push(json!({"tag": "br"}));
                            nodes_vec.push(text.clone());
                        }
                    }
                    block = self.text_block(&nodes_vec, false);
                }
                "markdown" | "note" | "plain_text" | "lark_md" | "text" => {
                    let nested = prop.get("elements").filter(|v| v.is_array()).cloned();
                    let nodes_vec = match nested {
                        Some(Value::Array(arr)) => arr,
                        _ => vec![node.clone()],
                    };
                    block = self.text_block(&nodes_vec, tag == "note");
                }
                _ => {
                    if let Some(elements) = prop.get("elements").filter(|v| v.is_array()) {
                        result.extend(self.blocks(elements, depth + 1));
                    }
                }
            }
            if let Some(b) = block {
                result.push(b);
            }
        }
        result
    }
}

/// Return a bounded, render-ready description of a type-13 card message, or
/// `None` when `content` is not a card (`card_view`).
pub fn card_view(content: &Value) -> Option<Value> {
    let card = content.get("cardContent").filter(|v| v.is_object())?;
    let mut reader = CardReader::new();
    let body: Value = match card.get("jsonBody") {
        Some(Value::String(s)) => serde_json::from_str::<Value>(s).unwrap_or(Value::Null),
        _ => Value::Null,
    };
    if !body.is_object() {
        let richtext = card.get("richtext").filter(|v| v.is_object());
        let inner = richtext.and_then(|r| r.get("innerText")).and_then(|v| v.as_str()).unwrap_or("");
        let text: String = inner.trim().chars().take(TEXT_BUDGET).collect();
        let blocks: Vec<Value> = if text.is_empty() {
            Vec::new()
        } else {
            vec![json!({"type": "text", "runs": [{"text": text}]})]
        };
        return Some(json!({"label": "卡片", "title": "", "blocks": blocks}));
    }
    let header = body.get("header").filter(|v| v.is_object()).cloned().unwrap_or(Value::Null);
    let head: Value = {
        let props = properties(&header);
        if props.is_object() {
            props.clone()
        } else {
            header.clone()
        }
    };
    let config = body.get("config").filter(|v| v.is_object());
    let summary = config.and_then(|c| c.get("summary")).filter(|v| v.is_object());
    let mut tags: Vec<Value> = Vec::new();
    for entry in items_limited(head.get("textTagList"), Some(6)) {
        let prop = properties(entry);
        let text = reader.plain(prop.get("text").unwrap_or(&Value::Null));
        if !text.is_empty() {
            let mut obj = Map::new();
            let t: String = text.chars().take(60).collect();
            obj.insert("text".into(), json!(t));
            if let Some(color) = prop.get("color").and_then(|v| v.as_str()) {
                if is_color(Some(color)) {
                    obj.insert("color".into(), json!(color));
                }
            }
            tags.push(Value::Object(obj));
        }
    }
    let root = body
        .get("newBody")
        .filter(|v| v.is_object())
        .or_else(|| body.get("body").filter(|v| v.is_object()))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let elements: Value = if root.get("property").is_some() {
        properties(&root).get("elements").cloned().unwrap_or(Value::Null)
    } else {
        root.get("elements").cloned().unwrap_or(Value::Null)
    };
    let template = head.get("template").and_then(|v| v.as_str()).filter(|t| is_color(Some(t)));
    let title_node = head.get("title").cloned().unwrap_or(Value::Null);
    let subtitle_node = head.get("subtitle").cloned().unwrap_or(Value::Null);
    let title: String = reader.plain(&title_node).chars().take(300).collect();
    let subtitle: String = reader.plain(&subtitle_node).chars().take(300).collect();
    let summary_text: String = summary
        .and_then(|s| s.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(300)
        .collect();
    let blocks = reader.blocks(&elements, 0);
    let mut view = Map::new();
    view.insert("label".into(), json!("卡片"));
    view.insert("title".into(), json!(title));
    view.insert("subtitle".into(), json!(subtitle));
    view.insert("template".into(), match template {
        Some(t) => json!(t),
        None => json!(null),
    });
    view.insert("tags".into(), Value::Array(tags));
    view.insert("summary".into(), json!(summary_text));
    view.insert("blocks".into(), Value::Array(blocks));
    Some(Value::Object(view))
}

fn run_text(runs: &Value) -> String {
    runs.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
                .collect::<String>()
                .trim()
                .to_string()
        })
        .unwrap_or_default()
}

fn collect_card_block_lines(blocks: &Value, lines: &mut Vec<String>) {
    let Some(arr) = blocks.as_array() else { return };
    for block in arr {
        if !block.is_object() {
            continue;
        }
        let kind = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "text" => {
                let rendered = run_text(&block.get("runs").cloned().unwrap_or(Value::Null));
                if !rendered.is_empty() {
                    lines.push(rendered);
                }
            }
            "code" => {
                let code = block.get("text").and_then(|v| v.as_str()).unwrap_or("").trim_matches('\n');
                if !code.is_empty() {
                    let lang = block.get("language").and_then(|v| v.as_str()).unwrap_or("").trim();
                    lines.push(format!("```{lang}\n{code}\n```"));
                }
            }
            "columns" => {
                if let Some(cols) = block.get("columns").and_then(|v| v.as_array()) {
                    for col in cols {
                        collect_card_block_lines(col, lines);
                    }
                }
            }
            "table" => {
                let header: Vec<String> = block
                    .get("header")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|c| c.as_str()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect())
                    .unwrap_or_default();
                if !header.is_empty() {
                    lines.push(header.join(" | "));
                }
                if let Some(rows) = block.get("rows").and_then(|v| v.as_array()) {
                    for row in rows {
                        let cells: Vec<String> = row
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .filter(|cell| cell.is_array())
                                    .map(|cell| run_text(cell))
                                    .collect::<Vec<String>>()
                            })
                            .unwrap_or_default()
                            .into_iter()
                            .map(|s| s.trim().to_string())
                            .collect();
                        if cells.iter().any(|c| !c.is_empty()) {
                            lines.push(cells.join(" | "));
                        }
                    }
                }
            }
            "panel" => {
                let title = run_text(&block.get("title").cloned().unwrap_or(Value::Null));
                if !title.is_empty() {
                    lines.push(title);
                }
                collect_card_block_lines(&block.get("blocks").cloned().unwrap_or(Value::Null), lines);
            }
            "actions" => {
                let mut labels: Vec<String> = Vec::new();
                if let Some(buttons) = block.get("buttons").and_then(|v| v.as_array()) {
                    for button in buttons {
                        if !button.is_object() {
                            continue;
                        }
                        let text = button.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                        let url = button.get("url").and_then(|v| v.as_str()).unwrap_or("").trim();
                        if !text.is_empty() && !url.is_empty() {
                            labels.push(format!("{text} ({url})"));
                        } else if !text.is_empty() || !url.is_empty() {
                            labels.push(if !text.is_empty() { text.to_string() } else { url.to_string() });
                        }
                    }
                }
                if !labels.is_empty() {
                    lines.push(labels.join(" / "));
                }
            }
            _ => {}
        }
    }
}

/// Convert a `card_view` dict into complete readable plain text for search,
/// Agent analysis, and the `content.text` fallback (`card_text`).
pub fn card_text(card: &Value, limit: usize) -> String {
    if !card.is_object() {
        return String::new();
    }
    let mut body_lines: Vec<String> = Vec::new();
    collect_card_block_lines(&card.get("blocks").cloned().unwrap_or(Value::Null), &mut body_lines);
    let truncated = |s: &str| -> String { s.chars().take(limit).collect() };
    if body_lines.is_empty() {
        let summary = card.get("summary").and_then(|v| v.as_str());
        let title = card.get("title").and_then(|v| v.as_str());
        let fallback = visible_text(&[summary, title]);
        let base = if fallback.is_empty() { "卡片消息".to_string() } else { fallback };
        return truncated(&base);
    }
    let mut parts: Vec<String> = Vec::new();
    let title = visible_text(&[card.get("title").and_then(|v| v.as_str())]);
    let subtitle = visible_text(&[card.get("subtitle").and_then(|v| v.as_str())]);
    if !title.is_empty() {
        let header = if !subtitle.is_empty() && !title.contains(&subtitle) {
            format!("{title} — {subtitle}")
        } else {
            title
        };
        parts.push(header);
    } else if !subtitle.is_empty() {
        parts.push(subtitle);
    }
    for line in body_lines {
        if !parts.is_empty() && line == parts[0] {
            continue;
        }
        parts.push(line);
    }
    truncated(&parts.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card_of(body: &Value) -> Value {
        json!({"cardContent": {"jsonBody": body.to_string()}})
    }

    #[test]
    fn http_url_rejects_xss_schemes_and_credentials() {
        assert_eq!(http_url(Some("https://example.com/a?b=c")), "https://example.com/a?b=c");
        assert_eq!(http_url(Some("http://example.com")), "http://example.com");
        assert_eq!(http_url(Some("javascript:alert(1)")), "");
        assert_eq!(http_url(Some("JaVaScRiPt:alert(1)")), "");
        assert_eq!(http_url(Some("data:text/html,<script>")), "");
        assert_eq!(http_url(Some("file:///etc/passwd")), "");
        assert_eq!(http_url(Some("https://")), "");
        assert_eq!(http_url(Some("https://user:pass@example.com")), "");
        assert_eq!(http_url(Some("https://example.com\u{0000}")), "");
        assert_eq!(http_url(Some(&format!("https://e.com/{}", "a".repeat(4100)))), "");
        assert_eq!(http_url(None), "");
    }

    #[test]
    fn card_view_parses_header_text_runs_and_buttons() {
        let body = json!({
            "header": {
                "title": {"tag": "plain_text", "property": {"content": "Release notice"}},
                "subtitle": {"tag": "plain_text", "property": {"content": "v1.2"}},
                "template": "blue",
                "textTagList": [{"tag": "text_tag", "property": {"text": {"tag": "plain_text", "property": {"content": "New"}}, "color": "green"}}]
            },
            "config": {"summary": {"content": "Release notice summary"}},
            "body": {"elements": [
                {"tag": "markdown", "property": {"elements": [
                    {"tag": "plain_text", "property": {"content": "Hello "}},
                    {"tag": "plain_text", "property": {"content": "world", "textStyle": {"attributes": ["bold"]}}},
                    {"tag": "at", "property": {"userName": "Alice"}},
                    {"tag": "a", "property": {"content": "Docs", "url": "https://example.com/docs"}},
                    {"tag": "a", "property": {"content": "Evil", "url": "javascript:alert(1)"}},
                    {"tag": "emotion", "property": {"key": "Lark_Emoji_Smirk_0"}}
                ]}},
                {"tag": "table", "property": {
                    "columns": [{"name": "a", "displayName": "Name"}, {"name": "b", "displayName": "Score"}],
                    "rows": [
                        {"a": {"data": "Alice"}, "b": {"data": 10}},
                        {"a": {"data": "Bob"}, "b": {"data": 20}}
                    ]
                }},
                {"tag": "button", "property": {"text": {"tag": "plain_text", "property": {"content": "Open"}}, "url": "https://example.com/open"}},
                {"tag": "button", "property": {"text": {"tag": "plain_text", "property": {"content": "Bad"}}, "url": "javascript:alert(1)"}}
            ]}
        });
        let view = card_view(&card_of(&body)).unwrap();
        assert_eq!(view["title"], "Release notice");
        assert_eq!(view["subtitle"], "v1.2");
        assert_eq!(view["template"], "blue");
        assert_eq!(view["summary"], "Release notice summary");
        assert_eq!(view["tags"][0]["text"], "New");
        assert_eq!(view["tags"][0]["color"], "green");

        let blocks = view["blocks"].as_array().unwrap();
        assert_eq!(blocks[0]["type"], "text");
        let runs = blocks[0]["runs"].as_array().unwrap();
        let styles: Vec<Option<&str>> = runs.iter().map(|r| r.get("style").and_then(|v| v.as_str())).collect();
        assert!(styles.contains(&Some("bold")));
        assert!(styles.contains(&Some("at")));
        assert!(styles.contains(&Some("link")));
        // The javascript: URL is rejected → the link run has no `url` field.
        let evil_run = runs.iter().find(|r| r["text"] == "Evil").unwrap();
        assert!(evil_run.get("url").is_none());
        // Emoji label resolved through the alias tables.
        let texts: Vec<&str> = runs.iter().filter_map(|r| r.get("text").and_then(|v| v.as_str())).collect();
        assert!(texts.contains(&"[SMIRK]"), "runs: {texts:?}");
        let open_run = runs.iter().find(|r| r["text"] == "Docs").unwrap();
        assert_eq!(open_run["url"], "https://example.com/docs");

        assert_eq!(blocks[1]["type"], "table");
        assert_eq!(blocks[1]["header"], json!(["Name", "Score"]));
        assert_eq!(blocks[1]["rows"][0][0][0]["text"], "Alice");
        assert_eq!(blocks[1]["rows"][1][1][0]["text"], "20");
        assert_eq!(blocks[2]["type"], "actions");
        assert_eq!(blocks[2]["buttons"][0]["text"], "Open");
        assert_eq!(blocks[2]["buttons"][0]["url"], "https://example.com/open");
        assert_eq!(blocks[2]["buttons"][1]["url"], "");
    }

    #[test]
    fn card_text_synthesizes_readable_plain_text() {
        let body = json!({
            "header": {"title": {"tag": "plain_text", "property": {"content": "Deploy"}}},
            "body": {"elements": [
                {"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "All green"}}]}},
                {"tag": "button", "property": {"text": {"tag": "plain_text", "property": {"content": "View"}}, "url": "https://example.com/view"}}
            ]}
        });
        let view = card_view(&card_of(&body)).unwrap();
        let text = card_text(&view, 8000);
        assert!(text.starts_with("Deploy\n"), "{text}");
        assert!(text.contains("All green"));
        assert!(text.contains("View (https://example.com/view)"));
    }

    #[test]
    fn card_view_returns_none_without_card_content() {
        assert!(card_view(&json!({"text": "plain"})).is_none());
        // A malformed jsonBody falls back to `richtext.innerText`.
        let fallback = card_view(&json!({"cardContent": {"jsonBody": "{not json", "richtext": {"innerText": "  fallback text  "}}})).unwrap();
        assert_eq!(fallback["title"], "");
        assert_eq!(fallback["blocks"][0]["runs"][0]["text"], "fallback text");
    }

    #[test]
    fn block_limit_caps_total_blocks() {
        let elements: Vec<Value> = (0..400)
            .map(|i| json!({"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": format!("line {i}")}}]}}))
            .collect();
        let body = json!({"body": {"elements": elements}});
        let view = card_view(&card_of(&body)).unwrap();
        assert_eq!(view["blocks"].as_array().unwrap().len(), BLOCK_LIMIT);
    }

    #[test]
    fn depth_limit_stops_deep_nesting() {
        // Nest containers deeper than DEPTH_LIMIT; the deepest text must be cut.
        let mut inner = json!({"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "deepest"}}]}});
        for _ in 0..(DEPTH_LIMIT + 4) {
            inner = json!({"tag": "container", "property": {"elements": [inner]}});
        }
        let body = json!({"body": {"elements": [
            json!({"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": "top"}}]}}),
            inner
        ]}});
        let view = card_view(&card_of(&body)).unwrap();
        let text = card_text(&view, 8000);
        assert!(text.contains("top"));
        assert!(!text.contains("deepest"), "depth limit must cut deep nesting: {text}");
    }

    #[test]
    fn text_budget_caps_total_text() {
        let big = "x".repeat(5000);
        let elements: Vec<Value> = (0..10)
            .map(|_| json!({"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": big}}]}}))
            .collect();
        let body = json!({"body": {"elements": elements}});
        let view = card_view(&card_of(&body)).unwrap();
        let view_text: String = view["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|b| b["runs"].as_array().unwrap().iter().filter_map(|r| r["text"].as_str()))
            .collect();
        assert!(view_text.chars().count() <= TEXT_BUDGET);
    }

    #[test]
    fn table_row_and_column_caps_apply() {
        let columns: Vec<Value> = (0..12).map(|i| json!({"name": format!("c{i}"), "displayName": format!("C{i}")})).collect();
        let rows: Vec<Value> = (0..50).map(|i| json!({"c0": format!("row {i}")})).collect();
        let body = json!({"body": {"elements": [{"tag": "table", "property": {"columns": columns, "rows": rows}}]}});
        let view = card_view(&card_of(&body)).unwrap();
        let t = &view["blocks"][0];
        assert_eq!(t["header"].as_array().unwrap().len(), TABLE_COLUMNS);
        assert_eq!(t["rows"].as_array().unwrap().len(), TABLE_ROWS);
    }

    #[test]
    fn column_set_caps_columns_at_six() {
        let cols: Vec<Value> = (0..10)
            .map(|i| json!({"tag": "column", "property": {"elements": [{"tag": "markdown", "property": {"elements": [{"tag": "plain_text", "property": {"content": format!("col{i}")}}]}}]}}))
            .collect();
        let body = json!({"body": {"elements": [{"tag": "column_set", "property": {"columns": cols}}]}});
        let view = card_view(&card_of(&body)).unwrap();
        assert_eq!(view["blocks"][0]["columns"].as_array().unwrap().len(), COLUMNS);
    }

    #[test]
    fn action_block_buttons_are_clamped_tightly_under_budget() {
        // 10,000 buttons in a single action block — a malicious card must not
        // be able to blow the 4 MiB NDJSON frame limit.
        let actions: Vec<Value> = (0..10_000)
            .map(|i| {
                json!({
                    "tag": "button",
                    "property": {
                        "text": {"tag": "plain_text", "property": {"content": format!("Button {i}")}},
                        "url": "https://example.com/action"
                    }
                })
            })
            .collect();
        let body = json!({"body": {"elements": [{"tag": "action", "property": {"actions": actions}}]}});
        let view = card_view(&card_of(&body)).unwrap();
        let blocks = view["blocks"].as_array().unwrap();
        assert_eq!(blocks.len(), 1, "one merged actions block");
        assert_eq!(blocks[0]["type"], "actions");
        let buttons = blocks[0]["buttons"].as_array().unwrap();
        assert!(
            buttons.len() <= MAX_BUTTONS_PER_BLOCK,
            "buttons must be capped at {MAX_BUTTONS_PER_BLOCK}, got {}",
            buttons.len()
        );
        assert!(buttons.len() >= 1);
        // The whole serialized card view stays tiny (well under 4 MiB).
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(serialized.len() < 4 * 1024 * 1024, "card view too large: {}", serialized.len());
        assert!(serialized.len() < 64 * 1024, "card view should be small: {}", serialized.len());
    }

    #[test]
    fn action_block_button_text_is_charged_against_budget() {
        // Each button carries ~500 chars of text; the TOTAL rendered button
        // text must never exceed TEXT_BUDGET.
        let actions: Vec<Value> = (0..200)
            .map(|i| {
                json!({
                    "tag": "button",
                    "property": {
                        "text": {"tag": "plain_text", "property": {"content": format!("{}", "x".repeat(500)) + &i.to_string()}},
                        "url": "https://example.com/action"
                    }
                })
            })
            .collect();
        let body = json!({"body": {"elements": [{"tag": "action", "property": {"actions": actions}}]}});
        let view = card_view(&card_of(&body)).unwrap();
        let total_text: usize = view["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|b| b["buttons"].as_array().cloned().unwrap_or_default())
            .map(|b| b["text"].as_str().unwrap_or("").chars().count())
            .sum();
        assert!(total_text <= TEXT_BUDGET, "button text {total_text} exceeds TEXT_BUDGET");
        // No buttons once the budget is exhausted.
        let blocks = view["blocks"].as_array().unwrap();
        assert!(blocks.len() <= 1);
    }
}
