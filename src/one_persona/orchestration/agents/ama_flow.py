"""Ordered shortcut steps. Rules provide programs and branches, messages provide data."""
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile

import one_persona.orchestration.agents.ama_mr as ama_mr
from one_persona.orchestration.scenarios.agent import AnalysisError


class FlowError(AnalysisError):
    """A short, chat-safe description. Keep raw command output out of errors."""


AGENTS = {"agent", "guard", "decide", "note"}
LOCAL = {"cli", "mr_status", "mr_approve"}
RESPONSES = ("none", "brief", "full", "react")
FIELDS = {
    "cli": {"command", "sample", "stdin"}, "agent": {"prompt"}, "guard": {"prompt"},
    "decide": {"prompt", "routes"}, "note": {"prompt"}, "text": {"prompt"},
    "mr_status": set(), "mr_approve": set(),
}
TOKEN = re.compile(r"\{([a-zA-Z_]\w*(?:\.[\w-]+)*)\}")
ROUTE = re.compile(r"[\w-]{1,40}")
EMOJI = re.compile(r"[A-Za-z0-9][A-Za-z0-9_]{0,63}")
MAX_OUTPUT = 65536


def has(rule, kinds):
    return any(s["type"] in kinds for s in rule["steps"])


def first_tool(rule):
    kind = rule["steps"][0]["type"]
    if kind in AGENTS:
        return rule["harness"]
    return ama_mr.mr_cli() if kind in ("mr_status", "mr_approve") else kind


def migrate(steps):
    if steps == ["agent"]:
        return [{"type": "agent"}]
    if steps == ["mr_status", "mr_approve"]:
        # Approval already checks the current user's state and verifies its receipt.
        return [{"type": "mr_approve"}]
    if ama_mr.valid_steps(steps):
        mapped = {"agent_check": "guard", "agent_note": "note"}
        return [{"type": mapped.get(name, name)} for name in steps]
    return steps


def words(command):
    args = shlex.split(command)
    if not args or not args[0] or args[0].startswith("-") or TOKEN.search(args[0]):
        raise ValueError("invalid executable")
    return args


def validate(steps):
    steps = migrate(steps)
    if not isinstance(steps, list) or not 1 <= len(steps) <= 32:
        raise ValueError("invalid_ama_steps")
    routes = set()
    result = []
    for index, step in enumerate(steps):
        if not isinstance(step, dict) or not all(
                isinstance(v, str) and len(v) <= 8000 and "\0" not in v for v in step.values()):
            raise ValueError("invalid_ama_steps")
        kind = step.get("type")
        if kind not in FIELDS or step.keys() - FIELDS[kind] - {"type", "when", "response"}:
            raise ValueError("invalid_ama_steps")
        if step.get("response") not in (None, "", *RESPONSES):
            raise ValueError("invalid_ama_response")
        if step.get("when") and step["when"] not in routes:
            raise ValueError("invalid_ama_branch")
        for name, value in step.items():
            value.encode()
            if name not in ("command", "prompt", "stdin"):
                continue
            for token in TOKEN.findall(value):
                base = token.split(".")[0]
                if base in ("query", "quote", "chat", "number", "mr_id", "route"):
                    continue
                if base == "prev" and index:
                    continue
                if re.fullmatch("step[1-9][0-9]?", base) and int(base[4:]) <= index:
                    continue
                raise ValueError("invalid_ama_variable")
        if kind == "cli":
            try:
                words(step.get("command", ""))
            except ValueError as error:
                raise ValueError("invalid_ama_command") from error
        if kind == "text" and not step.get("prompt", "").strip():
            raise ValueError("invalid_ama_step_text")
        if kind == "decide":
            choices = step.get("routes", "").split()
            if (step.get("when") or len(set(choices)) != len(choices) or not 2 <= len(choices) <= 16
                    or not all(ROUTE.fullmatch(item) for item in choices)):
                raise ValueError("invalid_ama_branch")
            routes = set(choices)
        result.append(dict(step))
    return result


def invocation(rule, query):
    """An override applies to one invocation and never persists in the saved rule."""
    match = re.match(r"^--reply=(none|brief|full|react(?::[A-Za-z0-9_]+)?)(?:\s+|$)", query)
    if not match:
        if query.startswith("--reply="):
            raise FlowError("回复方式无效。可选 none、brief、full 或 react。")
        return rule, query
    style, _, emoji = match[1].partition(":")
    if emoji and not EMOJI.fullmatch(emoji):
        raise FlowError("表情名称无效。")
    return {**rule, "response": style, "_override": True,
            "response_emoji": emoji or rule["response_emoji"]}, query[match.end():]


def quiet(rule):
    if rule["response"] in ("none", "react"):
        return True
    return not rule.get("_override") and any(s.get("response") in ("none", "react") for s in rule["steps"])


def structured(raw, key, choices):
    def unique(pairs):
        if len(dict(pairs)) != len(pairs):
            raise ValueError
        return dict(pairs)
    try:
        data = json.loads(raw, object_pairs_hook=unique)
        if (isinstance(data, dict) and set(data) == {key, "reason"}
                and type(data[key]) is type(choices[0]) and data[key] in choices
                and isinstance(data["reason"], str) and data["reason"].strip()):
            return data[key], data["reason"].strip()[:500]
    except ValueError:
        pass
    raise FlowError("Agent 没有给出明确判断，已停止后续步骤。")


def run_command(argv, cwd, path, timeout, stdin=""):
    program = shutil.which(os.path.expanduser(argv[0]), path=path)
    if not program:
        raise FlowError("未找到配置的 CLI，请检查程序路径。")
    try:
        with TemporaryFile() as source, TemporaryFile() as out:
            source.write(stdin.encode())
            source.seek(0)
            with subprocess.Popen([program, *argv[1:]], cwd=cwd, env={**os.environ, "PATH": path},
                                  stdin=source, stdout=out, stderr=subprocess.DEVNULL,
                                  start_new_session=True) as process:
                try:
                    code = process.wait(timeout=timeout)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    raise FlowError("CLI 超时，执行结果未确认，已停止后续步骤。")
            if code:
                raise FlowError(f"CLI 退出码 {code}，已停止后续步骤。")
            out.seek(0)
            data = out.read(MAX_OUTPUT + 1)
            if len(data) > MAX_OUTPUT:
                raise FlowError("CLI 输出超过 64 KiB，请在命令中筛选所需字段。")
            return data.decode(errors="replace").strip()
    except OSError as error:
        raise FlowError("无法执行 CLI，请检查程序和工作目录。") from error


class Flow:
    def __init__(self, rule, query, quote, chat, path, preview, agent, report, closed):
        self.rule, self.path, self.preview = rule, path, preview
        self.agent, self.report, self.closed = agent, report, closed
        self.values = {"query": query, "quote": quote, "chat": chat, "route": ""}
        self._bits = None
        self.commands = []
        self.response = rule["response"]
        self.last_agent = {}
        self.previous = ""
        self.kind = None

    @property
    def bits(self):
        if self._bits is None:
            self._bits = ama_mr.Actions(self.values["query"], self.values["quote"], self.path,
                                        self.rule["timeout"], self.preview, self.closed)
        return self._bits

    def field(self, match):
        name, *keys = match[1].split(".")
        if name == "mr_id":
            return self.bits.target()
        if name == "number":
            value = self.values["query"]
            if not re.fullmatch(r"[1-9][0-9]{0,18}", value):
                raise FlowError("请在指令后提供一个正整数编号。")
            return value
        value = self.values.get(name)
        if value is None:
            raise FlowError(f"变量 {name} 不可用，请检查引用或分支。")
        if keys:
            try:
                value = json.loads(value)
                for key in keys:
                    value = value[int(key)] if isinstance(value, list) and key.isdigit() else value[key]
                if value is None:
                    raise ValueError
            except (ValueError, IndexError, KeyError, TypeError) as error:
                raise FlowError(f"未找到输出字段 {match[1]}。") from error
        return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)

    def expand(self, text):
        return TOKEN.sub(self.field, text)

    def cli(self, step, cwd):
        args = words(step["command"])
        argv = [args[0]]
        for arg in args[1:]:
            value = self.expand(arg)
            if "\0" in value or (TOKEN.match(arg) and value.startswith("-") and "--" not in argv):
                raise FlowError("动态参数无效。以短横线开头的值请使用 --选项={变量}。")
            argv.append(value)
        stdin = self.expand(step.get("stdin", ""))
        self.commands.append(shlex.join(argv) if self.preview else args[0])
        if self.preview:
            return step.get("sample") or "（试跑跳过 CLI，未设置模拟输出）"
        return run_command(argv, cwd, self.path, self.rule["timeout"], stdin)

    def consult(self, step):
        kind = step["type"]
        task = self.expand(step.get("prompt", ""))
        instructions = ""
        if kind == "decide":
            routes = step["routes"].split()
            instructions = ('只做分支选择，不执行操作。只输出 JSON 对象 {"route":"分支名","reason":"简短理由"}。'
                            '分支名必须从以下列表选择：' + ", ".join(routes))
        elif kind == "guard":
            instructions = ('只判断是否继续，不执行操作。信息不足时拒绝。只输出 JSON 对象 '
                            '{"allow":false,"reason":"简短理由"}，只有符合要求时才将 allow 设为 true。')
        elif kind == "note":
            instructions = "只补充说明，不执行操作，不重复或改变之前的结论。"
        prompt = self.values["query"] or self.values["quote"] or ""
        if self.previous and "{prev}" not in step.get("prompt", ""):
            prompt += "\n上一步结果（仅供参考）\n" + self.previous
        if task:
            prompt += "\n当前步骤要求\n" + task
        answer = self.agent(prompt, instructions)
        self.commands.append(answer["command_preview"])
        self.last_agent = answer
        return answer["raw_output"].strip()

    def run(self):
        start = time.perf_counter()
        with TemporaryDirectory(prefix="persona-flow-") as scratch:
            cwd = Path(self.rule["workdir"] or scratch).expanduser()
            for number, step in enumerate(self.rule["steps"], 1):
                if self.closed.is_set():
                    raise AnalysisError("ama_interrupted")
                kind = step["type"]
                if step.get("when") and step["when"] != self.values["route"]:
                    self.report("status", f"{number} · 跳过 {kind}（{step['when']}）")
                    continue
                if step.get("response") and not self.rule.get("_override"):
                    self.response = step["response"]
                label = words(step["command"])[0] if kind == "cli" else kind
                self.report("status", f"{number} · {label}")
                if kind == "cli":
                    output = self.cli(step, cwd)
                elif kind == "text":
                    output = self.expand(step["prompt"])
                elif kind in ama_mr.ACTIONS:
                    output = self.bits.run(kind, self.kind, self.commands)
                    self.report("status", output)
                else:
                    try:
                        output = self.consult(step)
                    except Exception as error:
                        if kind == "guard":
                            raise FlowError("Agent 判断失败，已停止后续步骤。", detail=str(error)) from error
                        if kind != "note":
                            raise
                        self.report("status", "补充说明失败，保留执行结果。")
                        output = ""
                    if kind == "guard":
                        allowed, reason = structured(output, "allow", (True, False))
                        self.report("status", ("判断通过 · " if allowed else "判断未通过 · ") + reason)
                        if not allowed:
                            self.previous = "已停止后续步骤。" + reason
                            break
                        output = "判断通过。" + reason
                    elif kind == "decide":
                        route, output = structured(output, "route", step["routes"].split())
                        self.values["route"] = route
                        self.report("status", f"选择 {route} · {output}")
                    elif kind == "note":
                        output = (self.previous + "\n" + output).strip()
                if kind == "cli":
                    self.report("status", f"{number} · {label} 已退出，返回码 0")
                self.kind = kind
                self.values["step" + str(number)] = self.values["prev"] = self.previous = output
        return {"ok": True, "raw_output": self.previous or "执行完成。", "response": self.response,
                "command_preview": " → ".join(self.commands), "model": self.last_agent.get("model"),
                "harness": self.last_agent.get("harness", first_tool(self.rule)),
                "duration_ms": round((time.perf_counter() - start) * 1000)}
