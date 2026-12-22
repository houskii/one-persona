"""Resolve desktop images only from the active watcher's account and installed app."""

from base64 import b64encode
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory

ASSETS = Path("/Applications/Lark.app/Contents/Frameworks/Lark Framework.framework/Versions/Current/Resources/assets/emoji")
IMAGE_LIMIT = 10 * 1024 * 1024
# Reaction identifiers that differ from the built-in sprite filenames.
STEMS = {
    "2021": "twentytwentyone", "2022": "twentytwentytwo", "AINailedIt": "ainaileditzh",
    "UPPERLEFT": "click", "ERROR": "errr", "APPLAUSE": "applaud", "XBLUSH": "blush",
    "JIAYI": "plusone", "BLUSH": "grin", "18X": "eighteen", "GeneralVacation": "onleavestatus",
    "OBSESSED": "hearts", "HAUGHTY": "irritated", "MUSCLE": "fighton",
    "Responsible": "bereliableandtakeownership", "Ambitious": "bepatientandthinklongterm",
}


def image_type(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    return None


def read_image(path, limit):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
        return None
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) <= limit and image_type(data):
        return data
    return None


def normalize(value):
    return re.sub("[^a-z0-9]", "", value.lower())


class LocalMedia:
    def __init__(self, resources, assets=ASSETS):
        self.resources = Path(resources)
        self.assets = assets
        self.coords = {}
        self.catalog = []
        try:
            names = json.loads((assets / "emojiKeyToI18n.json").read_text())
            self.coords = json.loads((assets / "sprite-meta.json").read_text())["coords"]
        except (OSError, ValueError, KeyError):
            return
        files = {normalize(re.sub(r"^emoji_|(_v\d+)?\.png$", "", name)): name
                 for name in self.coords if name.startswith("emoji_")}
        for key, translations in names.items():
            image = files.get(STEMS.get(key, normalize(key)))
            if image:
                self.catalog.append({"key": key, "text": translations.get("zh-CN") or key, "image_key": image})

    def emoji_image(self, key):
        if key not in self.coords or not re.fullmatch(r"[\w.-]+\.png", key):
            raise ValueError("unknown_emoji")
        rect = self.coords[key]
        # macOS ships sips. Crop on the first request only, then the dashboard
        # serves this PNG from its account-specific media store.
        with TemporaryDirectory() as directory:
            path = Path(directory) / "emoji.png"
            try:
                subprocess.run(["/usr/bin/sips", "--cropOffset", str(rect["y"]), str(rect["x"]),
                                "-c", str(rect["height"]), str(rect["width"]),
                                str(self.assets / "sprite-min.png"), "--out", str(path)],
                               capture_output=True, timeout=5, check=True)
            except (OSError, subprocess.SubprocessError) as error:
                raise ValueError("emoji_image_unavailable") from error
            data = read_image(path, 262144)
        if not data:
            raise ValueError("emoji_image_unavailable")
        return {"image_key": key, "mime_type": image_type(data), "data": b64encode(data).decode("ascii")}

    def image(self, ref, *, preview_only=False):
        directory = self.resources / ("stickers" if ref.sticker else "images")
        if directory.is_symlink() or not re.fullmatch(r"[A-Za-z0-9_-]{5,180}", ref.key):
            raise ValueError("image_unavailable")
        variants = ("_MIDDLE_WEBP", "_MIDDLE", "_THUMB_WEBP", "_THUMB")
        if ref.sticker or not preview_only:
            variants = ("", *variants)
        for variant in variants:
            for extension in (".jpg", ".png", ".webp", ".gif", ".jpeg", ""):
                data = read_image(directory / (ref.key + variant + extension), IMAGE_LIMIT)
                if data:
                    return data
        if len(ref.thumbnail) <= IMAGE_LIMIT and image_type(ref.thumbnail):
            return ref.thumbnail
        raise ValueError("image_not_cached_locally")
