"""Decode visible Lark desktop message elements. Resource references stay inside the service."""

from dataclasses import dataclass
import re

import one_persona.plugins.im_shadow_lark.emoji as emoji
from one_persona.plugins.im_shadow_lark.message_cards import card_view, card_text


@dataclass(frozen=True)
class Picture:
    key: str
    thumbnail: bytes = b""
    sticker: bool = False


@dataclass
class Body:
    content: object
    text: str
    pictures: tuple = ()
    extensions: tuple = ()
    card: dict | None = None

    def message_fields(self):
        return {"content": self.content,
                **({"extensions": list(self.extensions)} if self.extensions else {}),
                **({"display_card": self.card} if self.card else {})}


def fields(data):
    # Use im-shadow's wire reader only. Its recursive text extractor also returns
    # indexes, search annotations, CDN hosts and other non-message strings.
    from lark_shadow.store import _parse_fields
    result = {}
    if isinstance(data, bytes):
        for number, wire, value in _parse_fields(data) or ():
            if wire in (0, 2):
                result.setdefault(number, []).append(value)
    return result


def first(obj, number):
    return obj.get(number, (b"",))[0]


def string(obj, number):
    value = first(obj, number)
    return value.decode("utf-8", "replace") if isinstance(value, bytes) else ""


def child(obj, number):
    return fields(first(obj, number))


def picture(key, thumbnail=b"", *, sticker=False):
    if re.fullmatch(r"[A-Za-z0-9_-]{5,180}", key):
        return Picture(key, thumbnail if isinstance(thumbnail, bytes) else b"", sticker)
    return None


def annotations(obj):
    """Only project bounded display metadata. Unknown extension payloads stay private."""
    result = []
    for raw in obj.get(2001, ())[:16]:
        entry = fields(raw)
        kind = string(entry, 1)
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,48}", kind):
            kind = "unknown"
        if kind not in ("baike", "calendar"):
            result.append({"kind": kind})
            continue
        items = []
        for group in child(entry, 2).get(1, ())[:32]:
            for raw_item in child(fields(group), 2).get(1, ())[:32]:
                value = fields(raw_item)
                term = string(value, 2).strip()[:120]
                ref = string(child(value, 4), 1)
                item = {"term": term}
                if kind == "baike" and re.fullmatch(r"enterprise_[0-9]{1,24}", ref):
                    item["ref"] = ref
                if term and item not in items and len(items) < 16:
                    items.append(item)
        result.append({"kind": kind, "items": items})
    return tuple(result)


def forwarded(raw):
    return child(fields(raw), 600).get(1, ())


def forward_child(raw):
    obj = fields(raw)
    identifier, sender = string(obj, 1), string(obj, 20)
    kind, timestamp, content = first(obj, 2), first(obj, 5), first(obj, 8)
    if (not re.fullmatch(r"[1-9][0-9]{0,23}", identifier) or not isinstance(kind, int)
            or not isinstance(content, bytes) or not isinstance(timestamp, int)):
        raise ValueError("forward_contents_unavailable")
    if not re.fullmatch(r"[1-9][0-9]{0,18}", sender) or int(sender) >= 2**63:
        sender = ""
    return {"id": identifier, "type": kind, "sender_id": sender,
            "created_at": timestamp, "raw": content}


def decode(kind, raw, label):
    obj = fields(raw)
    if kind in (2, 4):
        body = rich_body(obj, kind, label)
        body.extensions = annotations(obj)
        return body
    if kind in (5, 10):
        if kind == 5:
            image = child(obj, 3)
            ref = picture(string(image, 1), first(image, 9))
            size = child(image, 2)
            width, height = first(size, 3), first(size, 4)
        else:
            ref = picture(string(obj, 4), sticker=True)
            width, height = first(obj, 400), first(obj, 401)
        if ref:
            origin = {name: n for name, n in (("width", width), ("height", height))
                      if isinstance(n, int) and 0 < n < 100000}
            return Body({"image": {"origin": origin}}, label, (ref,))
    if kind == 3 and string(obj, 5):
        name = string(obj, 5)[:300]
        size = first(obj, 6)
        return Body({"name": name, "size": size if isinstance(size, int) else None}, name)
    if kind == 11:
        forward = child(obj, 600)
        count = len(forward.get(1, ()))
        if count:
            title = string(forward, 3).strip()[:300] or "聊天记录"
            return Body({"title": title, "messageCount": count}, title)
    if kind == 13:
        data = child(obj, 1000)
        title = string(child(data, 6), 1).strip()
        # Parse once at the boundary so action payloads never enter the push log.
        raw_card = first(data, 15)
        if isinstance(raw_card, bytes) and 0 < len(raw_card) <= 1024 * 1024:
            try:
                card = card_view({"cardContent": {"jsonBody": string(data, 15)}})
                if card and (card.get("blocks") or card.get("title") or card.get("summary")):
                    text = card_text(card, limit=8000)
                    return Body(text, text, card=card)
            except (TypeError, ValueError, RecursionError, AttributeError):
                pass
        if title:
            return Body(title[:300], title[:300])
    return Body(label, label)


def rich_body(obj, kind, label):
    # Field 800 is the ordered rich-text tree. In particular, field 2001
    # contains dictionary annotations (baike), never authored text.
    rich = child(obj, 800)
    nodes = {}
    for item in rich.get(3, ()):
        entry = fields(item)
        identifier = first(entry, 1)
        if identifier:
            nodes[identifier] = child(entry, 2)
    pending = list(reversed(rich.get(1, ())))
    seen, pieces, refs, mentions = set(), [], [], []
    while pending:
        identifier = pending.pop()
        if identifier in seen or identifier not in nodes:
            continue
        seen.add(identifier)
        node = nodes[identifier]
        tag, properties = first(node, 1), child(node, 3)
        if tag == 1:
            pieces.append(string(child(properties, 3), 1))
        elif tag == 5:
            at = child(properties, 8)
            uid, name = string(at, 1), string(at, 2)
            if name:
                token = name if name.startswith("@") else "@" + name
                pieces.append(token)
                if uid.isascii() and uid.isdigit():
                    mentions.append({"id": uid, "label": token})
        elif tag == 6:
            link = child(properties, 7)
            pieces.append(string(link, 2) or string(link, 1))
        elif tag == 10:
            key = string(child(properties, 10), 1)
            if emoji.EMOJI_KEY.fullmatch(key):
                pieces.append("[" + emoji.label(key) + "]")
        elif tag == 2 and kind == 2 and len(refs) < 9:
            image = child(properties, 9)
            ref = picture(string(child(image, 26), 1) or string(image, 2), first(image, 23))
            if ref:
                refs.append(ref)
        elif tag == 37:
            lines = [string(child(fields(line), 1), 1) for line in child(properties, 37).get(2, ())]
            pieces.append("\n```\n" + "\n".join(lines) + "\n```\n")
        elif tag in (3, 4, 28, 30) and pieces and not pieces[-1].endswith("\n"):
            pieces.append("\n")
        pending.extend(reversed(node.get(4, ())))
    text = "".join(pieces).strip() or string(rich, 2).strip()
    title = string(obj, 1).strip() if kind == 2 else ""
    if title and not text.startswith(title):
        text = (title + "\n" + text).strip()
    text = text or ("图片" if refs else label)
    if not (refs or mentions):
        return Body(text, text)
    content = {"text": text}
    if mentions:
        content["mentions"] = mentions
    if refs:
        content["richText"] = {"imageIds": [str(n + 1) for n in range(len(refs))]}
    return Body(content, text, tuple(refs))
