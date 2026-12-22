"""The messenger's emoji set. Messages name an emoji by key; Persona writes it as [name], the way the messenger copies it."""
import json
from pathlib import Path
import re


from one_persona.core.config import web_root
ALIASES = json.loads((web_root() / "assets" / "emoji_aliases.json").read_text())
# Old messages use keys like Lark_Emoji_Smirk_0, and typed text may use an old name like 奸笑.
LEGACY_KEYS = ALIASES["legacy_keys"]
LEGACY_NAMES = ALIASES["legacy_names"]
EMOJI_KEY = re.compile(r"[\w.+-]{1,64}")
IMAGE_KEY = re.compile(r"[\w.-]{1,120}")


class Catalog:
    def __init__(self):
        self.version = None
        self.emojis = {}
        self.names = {}

    def load(self, catalog):
        """Take the rows the messenger returned. Invalid rows are skipped; an empty set keeps the current one."""
        emojis = {}
        for row in catalog.get("emojis") or []:
            if not isinstance(row, dict):
                continue
            key, image, text = row.get("key"), row.get("image_key"), row.get("text")
            if not (isinstance(key, str) and EMOJI_KEY.fullmatch(key) and isinstance(image, str) and IMAGE_KEY.fullmatch(image)):
                continue
            name = text.strip()[:40] if isinstance(text, str) and text.strip() else key
            emojis[key] = {"text": name, "image_key": image, "deleted": row.get("deleted") is True}
        if not emojis:
            return False
        names = {row["text"]: key for key, row in emojis.items() if not row["deleted"]}
        self.version, self.emojis, self.names = catalog.get("version"), emojis, names
        return True

    def key(self, value):
        """The current key for a key, an old key, or a name."""
        if not isinstance(value, str):
            return None
        emojis = self.emojis
        if value in emojis:
            return value
        return LEGACY_KEYS.get(value) or self.names.get(value) or LEGACY_NAMES.get(value) or value

    def label(self, value):
        key = self.key(value) or ""
        row = self.emojis.get(key)
        return row["text"] if row else key

    def image_key(self, value):
        row = self.emojis.get(self.key(value) or "")
        return row["image_key"] if row else None

    def page_view(self):
        """Names for the page: key → name, and every name or old key that resolves to a key."""
        emojis = self.emojis
        aliases = {**LEGACY_NAMES, **LEGACY_KEYS, **self.names}
        return {"version": self.version, "emojis": {key: row["text"] for key, row in emojis.items()},
                "aliases": {name: key for name, key in aliases.items() if key in emojis}}


CATALOG = Catalog()


def label(value):
    return CATALOG.label(value)
