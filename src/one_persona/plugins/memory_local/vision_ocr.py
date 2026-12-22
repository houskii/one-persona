"""Local macOS Vision OCR helper for extracting text from chat images without external APIs."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from threading import Lock


OCR_TEXT_CHARS = 300
OCR_COMPILE_TIMEOUT = 45
OCR_RUN_TIMEOUT = 30
CACHE_DIR = Path(os.environ.get("ONE_PERSONA_HOME", str(Path.home() / ".one-persona"))).expanduser() / "cache"

SWIFT_SOURCE = r"""
import Foundation
import Vision
import ImageIO

struct OcrResult: Encodable {
    let path: String
    let text: String
    let error: String?
}

func recognize(path: String) -> OcrResult {
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return OcrResult(path: path, text: "", error: "invalid_image")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        let observations = request.results ?? []
        let lines = observations.compactMap { $0.topCandidates(1).first?.string }
        return OcrResult(path: path, text: lines.joined(separator: "\n"), error: nil)
    } catch {
        return OcrResult(path: path, text: "", error: error.localizedDescription)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
let results = args.map(recognize)
do {
    let data = try JSONEncoder().encode(results)
    FileHandle.standardOutput.write(data)
} catch {
    fputs("encode_failed: \(error)\n", stderr)
    exit(1)
}
""".lstrip()

_BUILD_LOCK = Lock()
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def normalize_ocr_text(text, limit=OCR_TEXT_CHARS):
    if not isinstance(text, str):
        return ""
    cleaned = _CONTROL_RE.sub("", text)
    lines = [" ".join(line.split()) for line in cleaned.splitlines()]
    compact = " ".join(line for line in lines if line).strip()
    if limit and len(compact) > limit:
        return compact[:limit - 1].rstrip() + "…"
    return compact


def helper_binary(cache_dir=CACHE_DIR):
    """Compile the small macOS Vision OCR CLI once and reuse it across runs."""
    if sys.platform != "darwin":
        return None
    digest = sha256(SWIFT_SOURCE.encode("utf-8")).hexdigest()[:12]
    target = Path(cache_dir) / f"vision-ocr-{digest}"
    if target.is_file() and os.access(target, os.X_OK):
        return target
    swiftc = shutil.which("swiftc") or ("/usr/bin/swiftc" if Path("/usr/bin/swiftc").is_file() else None)
    if not swiftc:
        return None
    with _BUILD_LOCK:
        if target.is_file() and os.access(target, os.X_OK):
            return target
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="persona-ocr-build-") as temp_dir:
            src = Path(temp_dir) / "vision_ocr.swift"
            staged = target.parent / f".vision-ocr-{os.getpid()}-{digest}"
            src.write_text(SWIFT_SOURCE, encoding="utf-8")
            try:
                subprocess.run([swiftc, "-O", str(src), "-o", str(staged)],
                               check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                               timeout=OCR_COMPILE_TIMEOUT)
                os.chmod(staged, 0o700)
                staged.replace(target)
                return target
            except (OSError, subprocess.SubprocessError):
                staged.unlink(missing_ok=True)
                return None


def extract_images_text(items, *, timeout=OCR_RUN_TIMEOUT, limit=OCR_TEXT_CHARS, cache_dir=CACHE_DIR):
    """Run macOS Vision OCR on a batch of (key, bytes) pairs. Returns {key: text} for successful items."""
    if not items:
        return {}
    binary = helper_binary(cache_dir=cache_dir)
    if binary is None:
        return {}
    results = {}
    with tempfile.TemporaryDirectory(prefix="persona-ocr-") as temp_dir:
        temp_path = Path(temp_dir)
        os.chmod(temp_path, 0o700)
        path_to_key = {}
        paths = []
        for index, (key, blob) in enumerate(items):
            if not blob:
                continue
            file_path = temp_path / f"img_{index}.bin"
            file_path.write_bytes(blob)
            resolved = str(file_path)
            path_to_key[resolved] = key
            paths.append(resolved)
        if not paths:
            return {}
        try:
            proc = subprocess.run([str(binary), *paths], check=True, capture_output=True, timeout=timeout)
            payload = json.loads(proc.stdout.decode("utf-8"))
        except (OSError, subprocess.SubprocessError, ValueError):
            return {}
    if not isinstance(payload, list):
        return {}
    for entry in payload:
        if not isinstance(entry, dict):
            continue
        key = path_to_key.get(entry.get("path"))
        if key is None or entry.get("error"):
            continue
        results[key] = normalize_ocr_text(entry.get("text") or "", limit=limit)
    return results
