"""Native multi-turn agents for real commands. Probes use the isolated one-shot path."""
from contextlib import suppress
from hashlib import sha256
import json
import os
from pathlib import Path
from queue import Queue, Empty
import re
import signal
import subprocess
from tempfile import TemporaryDirectory
from threading import Lock, Thread, Timer
import time

from one_persona.orchestration.scenarios.agent import AnalysisError
from one_persona.orchestration.agents.ama_tools import TOOLCHAIN_VERSION

SESSION_TTL = 72 * 3600 * 1000
HOT_SECONDS = 900
NATIVE = ("agy", "codex")
IDENTIFIER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}")


def session_key(chat, rule):
    # Never carry a thread across an account (separate DB), chat, agent or permission boundary.
    fields = [TOOLCHAIN_VERSION, chat, rule["harness"], rule["agent"], rule["sandbox"], rule["workdir"]]
    return sha256(json.dumps(fields).encode()).hexdigest()


def parse_continue(query):
    m = re.match(r"^--continue(?:=([^\s]+))?(?:\s+|$)", query)
    if not m:
        return None, query
    return m.group(1) or "", query[m.end():].strip() or "继续"


def _clip(value, limit=8000):
    if value is None:
        return ""
    if not isinstance(value, str):
        try:
            value = json.dumps(value, ensure_ascii=False, indent=2)
        except (TypeError, ValueError):
            value = str(value)
    return value[:limit] + ("…（已截断）" if len(value) > limit else "")


def _extract_reasoning_text(item):
    parts = []
    for key in ("summary", "content", "text"):
        val = item.get(key)
        if isinstance(val, str) and val.strip():
            parts.append(val.strip())
        elif isinstance(val, list):
            for entry in val:
                if isinstance(entry, str) and entry.strip():
                    parts.append(entry.strip())
                elif isinstance(entry, dict):
                    t = entry.get("text") or entry.get("summary") or entry.get("content")
                    if isinstance(t, str) and t.strip():
                        parts.append(t.strip())
    return "\n".join(dict.fromkeys(parts))


class AgentPool:
    """Each key has at most one leased process. The caller serializes turns by chat."""
    def __init__(self):
        self.lock = Lock()
        self.workers = {}
        self.closed = False

    def discard(self, key, worker, lease=None):
        with self.lock:
            if self.workers.get(key) is not worker or lease is not None and lease != worker.lease:
                return
            del self.workers[key]
        worker.close()

    def terminate(self, key):
        """Terminate the live native worker for a session key, if one exists."""
        with self.lock:
            worker = self.workers.pop(key, None)
        if worker is None:
            return False
        worker.close()
        return True

    def close(self):
        with self.lock:
            self.closed = True
            active, self.workers = self.workers, {}
        for worker in active.values():
            worker.close()

    def run(self, key, sid, rule, args, workdir, path, prompt, on_session, progress, guard,
            *, system_prompt="", dynamic_tools=None, tool_handler=None, trace=None):
        signature = (tuple(args), rule["model"], rule["effort"], str(workdir), system_prompt,
                     json.dumps(dynamic_tools or [], ensure_ascii=False, sort_keys=True))
        with self.lock:
            if self.closed:
                raise AnalysisError("ama_interrupted")
            worker = self.workers.get(key)
            if worker and (not sid or worker.sid != sid or worker.signature != signature or worker.proc.poll() is not None):
                worker.close()
                del self.workers[key]
                worker = None
            if not worker:
                worker = Worker(rule, args, workdir, path, sid, guard, system_prompt=system_prompt,
                                dynamic_tools=dynamic_tools, tool_handler=tool_handler)
                worker.signature = signature
                self.workers[key] = worker
            worker.lease += 1
            if worker.timer:
                worker.timer.cancel()
        try:
            reply = worker.turn(rule, prompt, on_session, progress, trace=trace)
        except BaseException:
            self.discard(key, worker)
            raise
        with self.lock:
            if not self.closed:
                worker.timer = Timer(HOT_SECONDS, self.discard, args=(key, worker, worker.lease))
                worker.timer.daemon = True
                worker.timer.start()
        return reply, rule["model"] or None


class Worker:
    def __init__(self, rule, args, workdir, path, sid, guard, *, system_prompt="", dynamic_tools=None, tool_handler=None):
        self.sid = sid
        self.first = True
        self.lease = 0
        self.timer = None
        self.scratch = TemporaryDirectory(prefix="persona-agent-")
        self.cwd = str(workdir or self.scratch.name)
        self.queue = Queue()
        self.sequence = 0
        self.system_prompt = system_prompt
        self.dynamic_tools = dynamic_tools or []
        self.tool_handler = tool_handler
        if rule["sandbox"] == "auto":
            path = str(guard(Path(self.scratch.name))) + os.pathsep + path
        if rule["harness"] == "agy" and sid:
            args = [*args, "--conversation", sid]
        try:
            self.proc = subprocess.Popen(args, cwd=self.cwd, env={**os.environ, "PATH": path},
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            self.scratch.cleanup()
            raise
        Thread(target=self.reader, daemon=True, name="ama-native-output").start()

    def reader(self):
        try:
            for line in self.proc.stdout:
                try:
                    event = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(event, dict):
                    self.queue.put(event)
        finally:
            self.queue.put(None)

    def close(self):
        if self.timer:
            self.timer.cancel()
        if self.proc.poll() is None:
            with suppress(ProcessLookupError):
                os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(self.proc.pid, signal.SIGKILL)
                self.proc.wait()
        with suppress(OSError):
            self.proc.stdin.close()
            self.proc.stdout.close()
        self.scratch.cleanup()

    def send(self, obj):
        self.proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode())
        self.proc.stdin.flush()

    def read(self):
        remaining = min(self.deadline - time.monotonic(), self.idle)
        try:
            event = self.queue.get(timeout=max(0, remaining))
        except Empty:
            raise AnalysisError("ama_timeout") from None
        if event is None:
            raise AnalysisError("ama_native_disconnected")
        return event

    def turn(self, rule, prompt, on_session, progress, *, trace=None):
        self.idle = rule["timeout"]
        self.deadline = time.monotonic() + max(self.idle * 6, 1800)
        def bind(sid):
            if not isinstance(sid, str) or not IDENTIFIER.fullmatch(sid) or self.sid and self.sid != sid:
                raise AnalysisError("ama_session_mismatch")
            self.sid = sid
            on_session(sid)
        if not self.first:
            bind(self.sid)
        if rule["harness"] == "agy":
            reply = self.agy(prompt, bind, progress, trace=trace)
        else:
            reply = self.codex(rule, prompt, bind, progress, trace=trace)
        self.first = False
        return reply

    def agy(self, prompt, bind, progress, *, trace=None):
        self.send({"event": "user", "message": {"content": prompt}})
        text, current = [], None
        thought_buf = []
        while True:
            event = self.read()
            kind = event.get("event")
            if kind == "init":
                bind(event.get("conversation_id"))
                progress("status", "已接收任务")
            elif kind == "step_update":
                update = event.get("step_update") or {}
                step, index = update.get("step_type"), update.get("step_index")
                if step == "user_input":
                    progress("status", "已接收任务")
                if step not in ("thinking", "reasoning", "thought") and thought_buf:
                    if trace is not None:
                        trace.setdefault("thinking", []).append(_clip("".join(thought_buf).strip()))
                    thought_buf = []
                # Only public assistant text followed by another action is intermediate.
                # The last response belongs solely to the final delivery.
                if step in ("tool_call", "agent_response") and index != current and text:
                    chunk = "".join(text)
                    progress("commentary", chunk)
                    if trace is not None and chunk.strip():
                        trace.setdefault("thinking", []).append(_clip(chunk.strip()))
                    text = []
                if step == "agent_response":
                    current = index
                    if isinstance(update.get("text_delta"), str):
                        text.append(update["text_delta"])
                elif step in ("thinking", "reasoning", "thought"):
                    delta = update.get("text_delta") or update.get("text") or ""
                    if isinstance(delta, str) and delta:
                        thought_buf.append(delta)
                elif step == "tool_call":
                    done = update.get("state") == "DONE"
                    progress("tool", "工具执行完成" if done else "正在调用工具")
                    if done and trace is not None:
                        trace.setdefault("tool_calls", []).append({
                            "type": "toolCall",
                            "name": str(update.get("tool_name") or update.get("name") or "工具调用"),
                            "input": _clip(update.get("arguments") or update.get("input") or ""),
                            "output": _clip(update.get("result") or update.get("output") or ""),
                            "status": "error" if update.get("error") else "completed",
                        })
            elif kind == "result":
                if thought_buf and trace is not None:
                    trace.setdefault("thinking", []).append(_clip("".join(thought_buf).strip()))
                result = event.get("result") or {}
                if result.get("status") != "SUCCESS":
                    raise AnalysisError("ama_agy_failed")
                bind(result.get("conversation_id") or self.sid)
                return result.get("response") or "".join(text)

    def rpc(self, method, params):
        self.sequence += 1
        self.send({"id": self.sequence, "method": method, "params": params})
        early = []
        while True:
            event = self.read()
            if "method" in event:
                if "id" in event:
                    self.reject(event)
                elif method == "turn/start":
                    early.append(event)
                continue
            if event.get("id") == self.sequence:
                if event.get("error"):
                    raise AnalysisError("ama_codex_" + method.replace("/", "_") + "_failed")
                return event["result"], early

    def reject(self, event):
        self.send({"id": event["id"], "error": {"code": -32601, "message": "Interactive requests unavailable"}})

    def dynamic_tool_call(self, event, *, trace=None):
        params = event.get("params") or {}
        tool_name = params.get("tool") or "dynamicTool"
        tool_args = params.get("arguments", {})
        try:
            result = self.tool_handler(tool_name, tool_args)
            response = {"success": True, "structuredContent": result}
            if trace is not None:
                trace.setdefault("tool_calls", []).append({
                    "type": "dynamicTool", "name": str(tool_name),
                    "input": _clip(tool_args), "output": _clip(result), "status": "completed",
                })
        except Exception as error:
            response = {"success": False, "errorMessage": str(error)}
            if trace is not None:
                trace.setdefault("tool_calls", []).append({
                    "type": "dynamicTool", "name": str(tool_name),
                    "input": _clip(tool_args), "output": _clip(str(error)), "status": "error",
                })
        self.send({"id": event["id"], "result": response})

    def codex(self, rule, prompt, bind, progress, *, trace=None):
        if self.first:
            self.rpc("initialize", {"clientInfo": {"name": "persona", "version": "1.0"},
                                     "capabilities": {"experimentalApi": True}})
            self.send({"method": "initialized"})
            params = {"cwd": self.cwd, "approvalPolicy": "never",
                      "sandbox": "danger-full-access" if rule["sandbox"] == "auto" else "read-only"}
            if rule["model"]:
                params["model"] = rule["model"]
            if self.sid:
                params.update(threadId=self.sid, excludeTurns=True)
            if self.system_prompt:
                params["developerInstructions"] = self.system_prompt
            if self.dynamic_tools and not self.sid:
                params["dynamicTools"] = self.dynamic_tools
            result, _ = self.rpc("thread/resume" if self.sid else "thread/start", params)
            bind(result["thread"]["id"])
        params = {"threadId": self.sid, "input": [{"type": "text", "text": prompt}]}
        if rule["effort"]:
            params["effort"] = rule["effort"]
        if rule["model"]:
            params["model"] = rule["model"]
        result, early = self.rpc("turn/start", params)
        turn_id = result["turn"]["id"]
        progress("status", "已接收任务")
        final = ""
        reasoning_deltas = {}
        while True:
            event = early.pop(0) if early else self.read()
            if "id" in event and "method" in event:
                if event.get("method") == "item/tool/call" and self.tool_handler:
                    self.dynamic_tool_call(event, trace=trace)
                else:
                    self.reject(event)
                continue
            method, data = event.get("method"), event.get("params") or {}
            if data.get("threadId") != self.sid:
                continue
            if method == "turn/completed" and data["turn"]["id"] == turn_id:
                if trace is not None and reasoning_deltas:
                    for buf in reasoning_deltas.values():
                        txt = "".join(buf).strip()
                        if txt:
                            trace.setdefault("thinking", []).append(_clip(txt))
                    reasoning_deltas.clear()
                if data["turn"]["status"] != "completed":
                    raise AnalysisError("ama_codex_turn_failed")
                return final
            if data.get("turnId") != turn_id:
                continue
            if method in ("item/reasoning/summaryTextDelta", "item/reasoning/textDelta") and trace is not None:
                item_id = data.get("itemId") or "_default"
                delta = data.get("delta") or ""
                if isinstance(delta, str) and delta:
                    reasoning_deltas.setdefault(item_id, []).append(delta)
                continue
            item = data.get("item") or {}
            kind = item.get("type")
            if method == "item/completed":
                if kind == "agentMessage":
                    if item.get("phase") == "commentary":
                        text_val = item.get("text", "")
                        progress("commentary", text_val)
                        if trace is not None and text_val.strip():
                            trace.setdefault("thinking", []).append(_clip(text_val.strip()))
                    else:
                        final = item.get("text", "")
                elif kind == "reasoning" and trace is not None:
                    item_id = item.get("id")
                    buffered = "".join(reasoning_deltas.pop(item_id, [])).strip() if item_id else ""
                    extracted = _extract_reasoning_text(item) or buffered
                    if extracted:
                        trace.setdefault("thinking", []).append(_clip(extracted))
                elif kind == "commandExecution" and trace is not None:
                    cmd = item.get("command") or ""
                    if isinstance(cmd, list):
                        cmd = " ".join(str(p) for p in cmd)
                    exit_code = item.get("exitCode")
                    trace.setdefault("tool_calls", []).append({
                        "type": "commandExecution",
                        "name": "Shell 命令" + (f" (exit {exit_code})" if exit_code is not None else ""),
                        "input": _clip(cmd),
                        "output": _clip(item.get("aggregatedOutput") or item.get("output") or ""),
                        "status": "error" if exit_code not in (None, 0) or item.get("status") == "failed" else "completed",
                    })
                elif kind == "mcpToolCall" and trace is not None:
                    name = ".".join(p for p in (item.get("server"), item.get("tool")) if p) or "MCP 工具"
                    trace.setdefault("tool_calls", []).append({
                        "type": "mcpToolCall",
                        "name": name,
                        "input": _clip(item.get("arguments") or item.get("input") or ""),
                        "output": _clip(item.get("error") or item.get("result") or item.get("output") or ""),
                        "status": "error" if item.get("error") or item.get("status") == "failed" else "completed",
                    })
                elif kind == "fileChange" and trace is not None:
                    changes = item.get("changes") or item.get("files") or ""
                    trace.setdefault("tool_calls", []).append({
                        "type": "fileChange",
                        "name": "文件修改",
                        "input": _clip(changes),
                        "output": _clip(item.get("status") or "completed"),
                        "status": "error" if item.get("status") == "failed" else "completed",
                    })
                elif kind == "webSearch" and trace is not None:
                    trace.setdefault("tool_calls", []).append({
                        "type": "webSearch",
                        "name": "Web 搜索",
                        "input": _clip(item.get("query") or ""),
                        "output": _clip(item.get("results") or item.get("action") or ""),
                        "status": "completed",
                    })
            elif method == "turn/plan/updated":
                for step in data.get("plan", []):
                    if step.get("status") in ("inProgress", "in_progress"):
                        progress("plan", step["step"])
                        break
            elif method == "item/started":
                label = {"commandExecution": "正在执行命令", "fileChange": "正在修改文件",
                         "mcpToolCall": "正在调用工具", "webSearch": "正在搜索资料",
                         "collabAgentToolCall": "正在协调子任务"}.get(kind)
                if label:
                    progress("tool", label)
