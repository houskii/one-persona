"""Bits review primitives. Only the explicit approval step can submit a review."""
import json
import os
import re
import shutil
import subprocess
import time

from one_persona.orchestration.scenarios.agent import AnalysisError

ACTIONS = {"mr_status", "mr_approve"}
# Pre-workflow format accepted only on import.
STEPS = ("mr_status", "agent_check", "mr_approve", "agent_note")


def valid_steps(steps):
    return (isinstance(steps, list) and steps[:1] == ["mr_status"]
            and steps == [name for name in STEPS if name in steps])


DEFAULT_MR_BASE_URL = "https://devops.example.com"
DEFAULT_MR_CLI = "mr-cli"
DEFAULT_MR_SUBCMD = "code"


def mr_base_url():
    return (os.environ.get("ONE_PERSONA_MR_BASE_URL") or os.environ.get("PERSONA_MR_BASE_URL") or DEFAULT_MR_BASE_URL).rstrip("/")


def mr_cli():
    return os.environ.get("ONE_PERSONA_MR_CLI") or os.environ.get("PERSONA_MR_CLI") or DEFAULT_MR_CLI


def mr_subcmd():
    return os.environ.get("ONE_PERSONA_MR_SUBCMD") or os.environ.get("PERSONA_MR_SUBCMD") or DEFAULT_MR_SUBCMD


def link_pattern():
    return re.compile(
        r"(?<![A-Za-z0-9_?&=/])" + re.escape(mr_base_url())
        + r"/(?:[A-Za-z0-9._-]+/)?devops(?:/[1-9][0-9]{0,18})?/code/detail/([1-9][0-9]{0,18})"
        + r"/?(?:[?#][^\s<>\[\]()，。；、]*)?(?=$|[\s<>\[\]()，。；、])"
    )


class ReviewError(AnalysisError):
    pass


def target(query, quote=None):
    # Explicit arguments must be just a URL. A bare trigger uses only its direct parent.
    source = query.strip() or quote or ""
    pattern = link_pattern()
    matches = list(pattern.finditer(source))
    if (len(matches) != 1 or source.count("/code/detail/") != 1
            or (query.strip() and not pattern.fullmatch(source))):
        raise ReviewError("请直接引用一条只含一个 MR 链接的消息，或在指令后粘贴该链接。")
    return matches[0].group(1)


def invoke(path, timeout, *args):
    cli = mr_cli()
    binary = shutil.which(cli, path=path)
    if not binary:
        raise ReviewError(f"未点赞。本机未找到 {cli}。")
    try:
        result = subprocess.run(
            [binary, "--no-auto-upgrade", "--json", *args], env={**os.environ, "PATH": path},
            stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ReviewError(f"{cli} 未返回结果。") from error
    if result.returncode:
        raw = result.stdout + result.stderr
        if b"SAFETY_POLICY_CONFIRMATION_REQUIRED" in raw:
            raise ReviewError(f"未点赞。{cli} 要求人工确认。")
        if b"SAFETY_POLICY" in raw:
            raise ReviewError(f"未点赞。{cli} 策略禁止此操作。")
        raise ReviewError(f"{cli} 执行失败，请检查登录和评审权限。")
    try:
        value = json.loads(result.stdout)
    except (ValueError, UnicodeError):
        value = None
    # Approval is verified by a separate read. Never echo raw CLI output into a chat.
    return value if isinstance(value, dict) else {}


class Review:
    def __init__(self, mid, path, timeout):
        self.mid = mid
        self.path = path
        self.deadline = time.monotonic() + timeout
        who = self.call("auth", "userinfo").get("data")
        self.user = who.get("username") if isinstance(who, dict) else None
        if not isinstance(self.user, str) or not self.user.strip():
            raise ReviewError(f"未点赞。无法确认 {mr_cli()} 当前账号。")

    def call(self, *args):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise ReviewError("查询超时。")
        return invoke(self.path, min(remaining, 20), *args)

    def approved(self):
        info = self.call(mr_subcmd(), "mr", "review-status", "--mr-id", self.mid)
        reviewers = info.get("reviewers_info")
        if str(info.get("mr_id")) != self.mid or not isinstance(reviewers, list):
            raise ReviewError(f"无法核对 MR {self.mid} 的评审状态。")
        return any(isinstance(r, dict) and str(r.get("username")).split("@")[0].casefold() == self.user.casefold()
                   and r.get("review_role") == "RD" and r.get("approved") == "approved" for r in reviewers)

    def approve_and_verify(self):
        # A timeout can occur after the review service accepted the operation. Never repeat the write.
        failure = None
        try:
            self.call(mr_subcmd(), "mr", "approve", "--mr-id", self.mid)
        except ReviewError as error:
            failure = error
        for delay in (0, 1, 2):
            if time.monotonic() + delay >= self.deadline:
                break
            time.sleep(delay)
            try:
                if self.approved():
                    return f"MR {self.mid} 已点赞。"
            except ReviewError:
                break
        if failure:
            raise ReviewError(f"MR {self.mid} · {failure}")
        raise ReviewError(f"MR {self.mid} 点赞结果未确认，请在评审平台查看。")


class Actions:
    """Optional Bits adapter. A standalone approval always includes preflight and verification."""
    def __init__(self, query, quote, path, timeout, preview, closed):
        self.query, self.quote = query, quote
        self.path, self.timeout = path, timeout
        self.preview, self.closed = preview, closed
        self.review = None
        self.approved = False

    def target(self):
        return target(self.query, self.quote)

    def run(self, kind, previous, commands):
        mid = self.target()
        if self.review is None or (not self.preview and previous != "mr_status"):
            current = Review(mid, self.path, self.timeout)
            if self.review and self.review.user != current.user:
                raise ReviewError(f"未点赞。执行期间 {mr_cli()} 账号发生变化。")
            self.review = current
            commands.append(f"{mr_cli()} {mr_subcmd()} mr review-status --mr-id {mid}")
            self.approved = current.approved()
        if self.approved:
            return f"MR {mid} 你已点赞，无需重复操作。"
        if kind == "mr_status":
            return f"MR {mid} 暂未查到你的点赞。"
        if self.preview:
            return f"MR {mid} 暂未查到你的点赞。本次试跑未提交。"
        if self.closed.is_set():
            raise AnalysisError("ama_interrupted")
        commands.append(f"{mr_cli()} {mr_subcmd()} mr approve --mr-id {mid}")
        return self.review.approve_and_verify()
