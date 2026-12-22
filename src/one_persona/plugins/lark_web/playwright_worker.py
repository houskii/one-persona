#!/usr/bin/env python3
"""Playwright worker that keeps one logged-in messenger page for the Persona service."""
import argparse
import asyncio
from contextlib import suppress
import json
import os
from pathlib import Path
import re
import signal
import socket
import sys
import time
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.async_api import Error as PlaywrightError, async_playwright


HERE = Path(__file__).resolve().parent
PUSH_BINDING = "__personaPushBatch"
MAX_LINE = 64 * 1024 * 1024
ACK_TIMEOUT = 10
READY_TIMEOUT = 60
HEALTH_INTERVAL = 15
# Periodically exercise the messenger's real SDK transport instead of trusting passport.getUserId() alone.
SDK_PROBE_EVERY = 4
SDK_PROBE_TIMEOUT = 15
SDK_PROBE_FAILURES = 2
USER_AGENT_FILE = "persona-user-agent.txt"
# The messenger keeps everything it has read in IndexedDB and loads it into its shared workers on start.
# 5 GB of IndexedDB made the renderer use 4 to 6 GB; after clearing it, 1.5 to 1.9 GB.
STARTUP_STORAGE_LIMIT_MB = 512
SYNC_WAIT = 20
STALE_PAGE_ERRORS = (
    "Execution context was destroyed", "Cannot find context", "disposed", "Target page, context or browser has been closed",
    "Target closed", "frame was detached", "Frame was detached",
)
# Walks the globals two levels deep and adds up WebAssembly memories, for diagnostics only.
WASM_SCAN = """() => {
  const seen = new Set();
  let total = 0;
  const visit = (value, depth) => {
    if (!value || (typeof value !== "object" && typeof value !== "function") || seen.has(value) || depth > 3) return;
    seen.add(value);
    if (value instanceof WebAssembly.Memory) { total += value.buffer.byteLength; return; }
    if (value instanceof WebAssembly.Instance) { visit(value.exports, depth + 1); return; }
    let names;
    try { names = Object.getOwnPropertyNames(value); } catch { return; }
    for (const name of names.slice(0, 3000)) {
      let item;
      try { item = value[name]; } catch { continue; }
      visit(item, depth + 1);
    }
  };
  visit(globalThis, 0);
  return total;
}"""
# The bridge checks the active account before and after a read, as the Orca background jobs did.
CALL = """async ([bridge, attachments, request, verifyScope]) => {
  if (!verifyScope) return bridge(request, attachments);
  const account = JSON.parse(await bridge({method: "account"}));
  if (!account.ok) return JSON.stringify(account);
  const scope = account.result.scope;
  if (request.scope && request.scope !== scope) return JSON.stringify({ok: false, error: "messenger_account_changed"});
  return bridge({...request, scope}, attachments);
}"""


def messenger_page(url, target):
    try:
        current, expected = urlsplit(url), urlsplit(target)
    except ValueError:
        return False
    return (current.scheme, current.netloc) == (expected.scheme, expected.netloc) and current.path.startswith(
        expected.path.rstrip("/"))


async def launch(playwright, profile, headless):
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    agent_file = profile / USER_AGENT_FILE
    agent = agent_file.read_text().strip() if agent_file.exists() else ""
    options = {"user_data_dir": str(profile), "headless": headless, "channel": "chromium",
               "viewport": {"width": 1280, "height": 860}, "locale": "zh-CN"}
    if os.environ.get("PERSONA_CHROMIUM_NO_SANDBOX") == "1":
        options["args"] = ["--no-sandbox"]
    if agent:
        options["user_agent"] = agent
    context = await playwright.chromium.launch_persistent_context(**options)
    if headless and not agent:
        # The site serves a compatibility page to the headless user agent.
        page = context.pages[0] if context.pages else await context.new_page()
        agent = (await page.evaluate("navigator.userAgent")).replace("HeadlessChrome", "Chrome")
        await context.close()
        agent_file.write_text(agent + "\n")
        context = await playwright.chromium.launch_persistent_context(**{**options, "user_agent": agent})
    return context


def stale(error):
    return any(text in str(error) for text in STALE_PAGE_ERRORS)


class Worker:
    def __init__(self, url, profile, writer):
        self.url = url
        self.profile = profile
        self.writer = writer
        self.write_lock = asyncio.Lock()
        self.bridge_script = (HERE / "js" / "web_bridge.js").read_text().strip()
        self.attachment_script = (HERE / "js" / "attachment_bridge.js").read_text().strip()
        self.boot = uuid4().hex[:8]
        self.loads = 0
        self.generation = None
        self.scope = None
        self.state = "starting"
        self.page = None
        self.bridge = None
        self.attachments = None
        self.ready = asyncio.Event()
        self.changed = asyncio.Event()
        self.stop_requested = asyncio.Event()
        self.acks = {}
        self.inflight = 0
        target = urlsplit(url)
        self.origin = f"{target.scheme}://{target.netloc}"
        self.after_reset = False
        self.storage_reset_at = None
        self.storage_checked = False
        self.resetting = False
        self.probe_ticks = 0
        self.probe_failures = 0

    async def send(self, message):
        data = json.dumps({"v": 1, **message}, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        async with self.write_lock:
            self.writer.write(data)
            await self.writer.drain()

    async def report(self, state, **fields):
        self.state = state
        await self.send({"type": "status", "state": state, "pid": os.getpid(), "url": self.page.url if self.page else None,
                         **fields})

    def invalidate(self, *_):
        self.bridge = self.attachments = None
        self.generation = None
        self.probe_ticks = 0
        self.probe_failures = 0
        self.ready.clear()
        self.changed.set()

    async def evaluate(self, request, verify_scope=False, attachments=None):
        return json.loads(await self.page.evaluate(CALL, [self.bridge, attachments, request, verify_scope]))

    async def prepare(self):
        self.ready.clear()
        started = time.monotonic()
        deadline = started + READY_TIMEOUT
        reported = None
        while True:
            self.changed.clear()
            if not messenger_page(self.page.url, self.url):
                # A redirect away from the messenger that persists past the first seconds is the login page.
                if reported != "login_required" and time.monotonic() - started > 5:
                    reported = "login_required"
                    await self.report("login_required")
                try:
                    await asyncio.wait_for(self.changed.wait(), 30 if reported else 1)
                except TimeoutError:
                    if reported:
                        await self.page.goto(self.url, wait_until="domcontentloaded")
                continue
            try:
                # One handle serves the whole document. A new document clears it through invalidate().
                if self.bridge is None:
                    self.bridge = await self.page.evaluate_handle(f"() => ({self.bridge_script})")
                result = await self.evaluate({"method": "account"})
            except PlaywrightError as error:
                if not stale(error):
                    raise
                self.bridge = None
                result = {"ok": False, "error": "messenger_runtime_unavailable"}
            if result.get("ok") is True and not self.storage_checked:
                # The quota manager reports the origin's usage only once the page has opened it.
                self.storage_checked = True
                before = await self.storage_mb()
                if before > STARTUP_STORAGE_LIMIT_MB:
                    await self.page.goto("about:blank", wait_until="load")
                    await self.clear_storage("startup", before=before)
                    await self.page.goto(self.url, wait_until="domcontentloaded")
                    continue
            if result.get("ok") is True:
                sdk_ok, sdk_error = await self.probe_sdk()
                if sdk_ok and self.bridge is not None:
                    break
                result = {"ok": False, "error": sdk_error or "messenger_runtime_unavailable"}
            if time.monotonic() >= deadline:
                if reported != "unavailable":
                    reported = "unavailable"
                    await self.report("unavailable", error=result.get("error"))
                deadline = time.monotonic() + READY_TIMEOUT
                await self.page.goto(self.url, wait_until="domcontentloaded")
            else:
                await asyncio.sleep(0.5)
        if self.after_reset:
            await self.wait_for_sync()
        self.loads += 1
        self.generation = f"{self.boot}-{self.loads}"
        self.scope = result["result"]["scope"]
        await self.send({"type": "ready", "generation": self.generation, "account_scope": self.scope,
                         "pid": os.getpid(), "url": self.page.url})
        self.state = "ready"
        self.ready.set()
        attached = await self.evaluate({"method": "push_attach", "binding": PUSH_BINDING})
        if attached.get("ok") is not True:
            await self.report("ready", push_error=attached.get("error"))

    async def probe_sdk(self):
        """Exercise the messenger SDK transport; account() only reads a cached user ID."""
        try:
            result = await asyncio.wait_for(
                self.evaluate({"method": "chats", "limit": 1, "cursor": None, "unread": False,
                               "pages": 1, "include_threads": False}, True),
                SDK_PROBE_TIMEOUT,
            )
        except TimeoutError:
            return False, "probe_timed_out"
        except PlaywrightError as error:
            if not stale(error):
                raise
            self.invalidate()
            return True, None
        if result.get("ok") is True:
            return True, None
        return False, str(result.get("error") or "probe_failed")

    async def monitor(self):
        while not self.stop_requested.is_set() and not self.resetting:
            if self.generation is None:
                await self.prepare()
                continue
            try:
                await asyncio.wait_for(self.changed.wait(), HEALTH_INTERVAL)
                continue
            except TimeoutError:
                pass
            if self.stop_requested.is_set() or self.resetting:
                return
            try:
                result = await self.evaluate({"method": "account"})
            except PlaywrightError as error:
                if not stale(error):
                    raise
                self.invalidate()
                continue
            if result.get("ok") is not True or result["result"]["scope"] != self.scope:
                self.invalidate()
                continue
            self.probe_ticks += 1
            if self.probe_ticks >= SDK_PROBE_EVERY:
                self.probe_ticks = 0
                ok, error = await self.probe_sdk()
                if not ok:
                    self.probe_failures += 1
                    print(f"Messenger SDK probe failed ({self.probe_failures}/{SDK_PROBE_FAILURES}): {error}",
                          file=sys.stderr, flush=True)
                    if self.probe_failures >= SDK_PROBE_FAILURES:
                        print("Restarting Playwright worker after repeated SDK probe failures",
                              file=sys.stderr, flush=True)
                        self.stop_requested.set()
                        return
                    continue
                self.probe_failures = 0
            await self.send({"type": "heartbeat", "generation": self.generation, "account_scope": self.scope})

    async def storage_mb(self):
        """IndexedDB the messenger origin keeps in the profile."""
        session = await self.page.context.new_cdp_session(self.page)
        try:
            usage = await session.send("Storage.getUsageAndQuota", {"origin": self.origin})
        finally:
            await session.detach()
        found = next((row["usage"] for row in usage.get("usageBreakdown", []) if row.get("storageType") == "indexeddb"), 0)
        return round(found / 1048576)

    async def clear_storage(self, reason, before=None):
        """Drop the messenger's local message store. Cookies, and so the login, stay."""
        if before is None:
            before = await self.storage_mb()
        session = await self.page.context.new_cdp_session(self.page)
        try:
            await session.send("Storage.clearDataForOrigin", {"origin": self.origin, "storageTypes": "indexeddb"})
        finally:
            await session.detach()
        self.after_reset = True
        self.storage_reset_at = time.time()
        await self.send({"type": "storage_reset", "reason": reason, "indexeddb_mb": before})

    async def wait_for_sync(self):
        """After a reset the SDK fills its first feed page within a few seconds. Reads wait for it."""
        deadline = time.monotonic() + SYNC_WAIT
        while time.monotonic() < deadline:
            try:
                page = await self.evaluate({"method": "chats", "limit": 50, "cursor": None, "unread": False,
                                            "pages": 1, "include_threads": False}, True)
                result = page.get("result") or {}
                if page.get("ok") and (result.get("previews_scanned", 0) >= 50 or not result.get("next_cursor")):
                    break
            except PlaywrightError as error:
                if not stale(error):
                    raise
            await asyncio.sleep(1)
        self.after_reset = False

    async def wasm_memory(self, scope):
        """Bytes held by WebAssembly memories reachable from the globals of a page or worker."""
        try:
            return await asyncio.wait_for(scope.evaluate(WASM_SCAN), 5)
        except (PlaywrightError, TimeoutError):
            return None

    async def metrics(self):
        """Renderer memory as the page sees it: the V8 heap, DOM size and listeners."""
        session = await self.page.context.new_cdp_session(self.page)
        try:
            await session.send("Performance.enable")
            values = {row["name"]: row["value"] for row in (await session.send("Performance.getMetrics"))["metrics"]}
            heap = await session.send("Runtime.getHeapUsage")
            counters = await session.send("Memory.getDOMCounters")
        finally:
            await session.detach()
        mb = lambda value: round(value / 1048576, 1)
        workers = []
        for worker in self.page.workers:
            size = await self.wasm_memory(worker)
            workers.append({"url": worker.url[-80:], "wasm_mb": mb(size) if size is not None else None})
        main_wasm = await self.wasm_memory(self.page)
        return {
            "indexeddb_mb": await self.storage_mb(),
            "main_wasm_mb": mb(main_wasm) if main_wasm is not None else None, "workers": workers,
            "js_heap_used_mb": mb(heap["usedSize"]), "js_heap_total_mb": mb(heap["totalSize"]),
            "embedder_heap_mb": mb(heap.get("embedderHeapUsedSize", 0)), "backing_storage_mb": mb(heap.get("backingStorageSize", 0)),
            "documents": counters.get("documents"), "nodes": counters.get("nodes"),
            "listeners": counters.get("jsEventListeners"), "layouts": values.get("LayoutCount"),
            "recalc_styles": values.get("RecalcStyleCount"), "task_seconds": round(values.get("TaskDuration", 0), 1),
        }

    async def trim(self):
        """Ask the renderer to collect garbage and drop caches, and report memory before and after."""
        before = await self.metrics()
        session = await self.page.context.new_cdp_session(self.page)
        try:
            await session.send("HeapProfiler.collectGarbage")
            await session.send("Memory.simulatePressureNotification", {"level": "critical"})
        finally:
            await session.detach()
        await asyncio.sleep(1)
        return {"before": before, "after": await self.metrics()}

    async def call(self, request, verify_scope):
        if self.state == "login_required":
            return {"ok": False, "error": "login_required"}
        if request["method"] in ("browser_metrics", "browser_trim", "browser_storage"):
            await self.ready.wait()
            try:
                if request["method"] == "browser_storage":
                    return {"ok": True, "result": {"indexeddb_mb": await self.storage_mb(),
                                                   "reset_at": self.storage_reset_at}}
                return {"ok": True, "result": await (self.metrics() if request["method"] == "browser_metrics" else self.trim())}
            except PlaywrightError:
                return {"ok": False, "error": "browser_error"}
        sending = request["method"] in ("send", "reply")
        for attempt in range(2):
            await self.ready.wait()
            try:
                attachments = None
                if request["method"] in ("attachments", "attachment_open", "attachment_read", "attachment_close"):
                    if self.attachments is None:
                        self.attachments = await self.page.evaluate_handle(f"() => ({self.attachment_script})")
                    attachments = self.attachments
                return await self.evaluate(request, verify_scope, attachments)
            except PlaywrightError as error:
                if not stale(error):
                    return {"ok": False, "error": "browser_error"}
                self.invalidate()
                # A send may have reached the page. The service confirms it through the saved receipt.
                if sending or attempt:
                    return {"ok": False, "error": "browser_call_failed"}
        return {"ok": False, "error": "browser_call_failed"}

    async def handle(self, message):
        request_id = message.get("request_id")
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        request = {**params, "method": message.get("method")}
        timeout = message.get("timeout_ms", 20_000) / 1000
        self.inflight += 1
        try:
            response = await asyncio.wait_for(self.call(request, message.get("verify_scope") is True), timeout)
        except TimeoutError:
            response = {"ok": False, "error": "browser_call_timed_out"}
        finally:
            self.inflight -= 1
        if not isinstance(response, dict) or "ok" not in response:
            response = {"ok": False, "error": "invalid_browser_response"}
        await self.send({"type": "result", "request_id": request_id,
                         **{key: response[key] for key in ("ok", "result", "error", "code") if key in response}})

    async def push(self, source, batch):
        # Only the bound messenger page may hand events to Persona.
        if self.page is None or source.get("page") is not self.page or source.get("frame") is not self.page.main_frame:
            return False
        if not self.ready.is_set() or not isinstance(batch, dict):
            return False
        batch_id, events = batch.get("batch_id"), batch.get("events")
        if not isinstance(batch_id, str) or re.fullmatch(r"[0-9a-f]{32}", batch_id) is None:
            return False
        if not isinstance(events, list) or len(events) > 2048 or not all(isinstance(event, dict) for event in events):
            return False
        generation = self.generation
        acknowledged = asyncio.get_running_loop().create_future()
        self.acks[(generation, batch_id)] = acknowledged
        try:
            await self.send({"type": "events", "generation": generation, "batch_id": batch_id,
                             "account_scope": self.scope, "events": events,
                             "dropped": batch.get("dropped") if type(batch.get("dropped")) is int else 0,
                             "recovery": batch.get("recovery") is True})
            await asyncio.wait_for(acknowledged, ACK_TIMEOUT)
            return True
        except TimeoutError:
            return False
        finally:
            self.acks.pop((generation, batch_id), None)

    async def reset_storage(self, reason):
        if self.resetting:
            return
        self.resetting = True
        try:
            # Wait for running requests, so a send is never cut off by the restart.
            for _ in range(150):
                if not self.inflight:
                    break
                await asyncio.sleep(0.2)
            self.invalidate()
            before = await self.storage_mb()
            # Unload the messenger document first so its SharedWorker releases IndexedDB locks, then exit
            # cleanly so the supervisor restarts Chromium fresh.
            await self.page.goto("about:blank", wait_until="load")
            await self.clear_storage(reason, before=before)
        finally:
            self.stop_requested.set()

    async def receive(self, reader):
        tasks = set()
        while line := await reader.readline():
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if not isinstance(message, dict):
                continue
            if message.get("type") == "request":
                task = asyncio.create_task(self.handle(message))
                tasks.add(task)
                task.add_done_callback(tasks.discard)
            elif message.get("type") == "ack":
                future = self.acks.get((message.get("generation"), message.get("batch_id")))
                if future is not None and not future.done():
                    future.set_result(True)
            elif message.get("type") == "reset_storage":
                task = asyncio.create_task(self.reset_storage(str(message.get("reason") or "requested")))
                tasks.add(task)
                task.add_done_callback(tasks.discard)
            elif message.get("type") == "shutdown":
                break

    async def run(self, reader):
        async with async_playwright() as playwright:
            context = await launch(playwright, self.profile, headless=True)
            closed = asyncio.Event()
            context.on("close", lambda _: closed.set())
            await context.expose_binding(PUSH_BINDING, self.push)
            self.page = context.pages[0] if context.pages else await context.new_page()
            for page in context.pages[1:]:
                await page.close()
            self.page.on("domcontentloaded", self.invalidate)
            self.page.on("crash", lambda _: closed.set())
            await self.report("starting")
            await self.page.goto(self.url, wait_until="domcontentloaded")
            jobs = [asyncio.create_task(self.receive(reader)), asyncio.create_task(self.monitor()),
                    asyncio.create_task(closed.wait()), asyncio.create_task(self.stop_requested.wait())]
            try:
                done, _ = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
                for job in done:
                    job.result()
            finally:
                for job in jobs:
                    job.cancel()
                if not closed.is_set():
                    await context.close()


async def serve(args):
    reader, writer = await asyncio.open_unix_connection(sock=socket.socket(fileno=args.fd), limit=MAX_LINE)
    worker = Worker(args.url, args.profile.expanduser(), writer)
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        await worker.run(reader)
    except asyncio.CancelledError:
        pass
    finally:
        writer.close()


def should_use_headless_login(explicit_headless):
    if explicit_headless:
        return True
    return sys.platform.startswith("linux") and not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY")


def write_private_bytes(path, data):
    path = Path(path).expanduser()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(temp, path)
        os.chmod(path, 0o600)
    except Exception:
        with suppress(OSError):
            temp.unlink()
        raise


async def read_account_scope(page, url, script):
    if not messenger_page(page.url, url):
        return None
    try:
        result = json.loads(await page.evaluate(f"({script})({{method: 'account'}})"))
    except (PlaywrightError, ValueError):
        return None
    if isinstance(result, dict) and result.get("ok") is True:
        return (result.get("result") or {}).get("scope")
    return None


def sanitize_url(url):
    try:
        parts = urlsplit(url)
        return f"{parts.scheme}://{parts.netloc}{parts.path}" if parts.scheme and parts.netloc else ""
    except ValueError:
        return ""


async def export_imshadow_cookies(context):
    """Persist the web session cookies for im-shadow's direct gateway actions."""
    cookies = await context.cookies()
    keep = [
        cookie for cookie in cookies
        if "larkoffice.com" in (cookie.get("domain") or "") or "feishu.cn" in (cookie.get("domain") or "")
    ]
    output = Path(os.environ.get(
        "IMSHADOW_WEB_COOKIES", str(Path.home() / ".im-shadow" / "lark" / "web-cookies.json")
    )).expanduser()
    write_private_bytes(output, (json.dumps(keep, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    return output, len(keep)


async def login(args):
    profile = args.profile.expanduser()
    script = (HERE / "js" / "web_bridge.js").read_text().strip()
    headless = should_use_headless_login(getattr(args, "headless", False))
    qr_image = getattr(args, "qr_image", None)
    if headless and qr_image is None:
        qr_image = profile.parent.parent / "login-qr.png"
    qr_path = qr_image.expanduser() if qr_image is not None else None
    try:
        async with async_playwright() as playwright:
            context = await launch(playwright, profile, headless=headless)
            try:
                page = context.pages[0] if context.pages else await context.new_page()
                await page.goto(args.url, wait_until="domcontentloaded")
                if headless:
                    print(f"Headless login active. Screenshot updates at {qr_path}. Scan the QR code with Feishu/Lark.",
                          file=sys.stderr, flush=True)
                else:
                    print("Log in with the browser window that opened. Persona continues after the messenger loads.",
                          file=sys.stderr, flush=True)
                deadline = time.monotonic() + args.timeout
                next_shot = 0.0
                scope = None
                while time.monotonic() < deadline and not page.is_closed():
                    scope = await read_account_scope(page, args.url, script)
                    if scope:
                        break
                    if qr_path is not None and time.monotonic() >= next_shot:
                        try:
                            png = await page.screenshot(type="png")
                            write_private_bytes(qr_path, png)
                            next_shot = time.monotonic() + 3.0
                        except (PlaywrightError, OSError):
                            next_shot = time.monotonic() + 3.0
                    await asyncio.sleep(1)
                if scope is None:
                    raise SystemExit("login_not_confirmed")
                agent = await page.evaluate("navigator.userAgent")
                (profile / USER_AGENT_FILE).write_text(agent.replace("HeadlessChrome", "Chrome") + "\n")
                try:
                    cookie_path, cookie_count = await export_imshadow_cookies(context)
                    print(f"Exported {cookie_count} web cookies for im-shadow to {cookie_path}",
                          file=sys.stderr, flush=True)
                except (OSError, ValueError) as error:
                    print(f"Could not export im-shadow web cookies: {error}", file=sys.stderr, flush=True)
            finally:
                await context.close()
    finally:
        if qr_path is not None:
            with suppress(OSError):
                qr_path.unlink()
    print(json.dumps({"scope": scope}))


async def export_session(args):
    profile = args.profile.expanduser()
    script = (HERE / "js" / "web_bridge.js").read_text().strip()
    async with async_playwright() as playwright:
        context = await launch(playwright, profile, headless=True)
        try:
            page = context.pages[0] if context.pages else await context.new_page()
            await page.goto(args.url, wait_until="domcontentloaded")
            deadline = time.monotonic() + args.timeout
            scope = None
            while time.monotonic() < deadline and not page.is_closed():
                scope = await read_account_scope(page, args.url, script)
                if scope:
                    break
                await asyncio.sleep(0.5)
            if not scope:
                raise SystemExit("export_session_login_required")
            state = await context.storage_state()
        finally:
            await context.close()
    payload = json.dumps({"scope": scope, "storage_state": state}, ensure_ascii=False).encode("utf-8")
    if args.output == "-":
        sys.stdout.buffer.write(payload + b"\n")
        sys.stdout.buffer.flush()
    else:
        write_private_bytes(Path(args.output), payload + b"\n")
        print(json.dumps({"scope": scope, "cookies": len(state.get("cookies", [])),
                          "origins": len(state.get("origins", []))}))


async def import_session(args):
    raw = sys.stdin.read() if args.input == "-" else Path(args.input).expanduser().read_text(encoding="utf-8")
    bundle = json.loads(raw)
    if not isinstance(bundle, dict) or not isinstance(bundle.get("storage_state"), dict):
        raise SystemExit("invalid_session_bundle")
    expected_scope = bundle.get("scope")
    state = bundle["storage_state"]
    cookies = state.get("cookies") or []
    origins = state.get("origins") or []
    profile = args.profile.expanduser()
    script = (HERE / "js" / "web_bridge.js").read_text().strip()
    async with async_playwright() as playwright:
        context = await launch(playwright, profile, headless=True)
        try:
            if cookies:
                await context.add_cookies(cookies)
            page = context.pages[0] if context.pages else await context.new_page()
            for entry in origins:
                origin = entry.get("origin")
                items = entry.get("localStorage") or []
                if not origin or not items:
                    continue
                target_parts = urlsplit(origin)
                if not target_parts.scheme or not target_parts.netloc:
                    continue
                try:
                    await page.goto(origin, wait_until="domcontentloaded", timeout=15_000)
                    landed = urlsplit(page.url)
                    if (landed.scheme, landed.netloc) != (target_parts.scheme, target_parts.netloc):
                        continue
                    await page.evaluate(
                        "(entries) => { for (const {name, value} of entries) localStorage.setItem(name, value); }",
                        items,
                    )
                except PlaywrightError:
                    continue
            await page.goto(args.url, wait_until="domcontentloaded")
            deadline = time.monotonic() + args.timeout
            scope = None
            while time.monotonic() < deadline and not page.is_closed():
                scope = await read_account_scope(page, args.url, script)
                if scope:
                    break
                await asyncio.sleep(0.5)
            verified = bool(scope and (not expected_scope or scope == expected_scope))
            current_url = sanitize_url(page.url)
        finally:
            await context.close()
    print(json.dumps({"scope": scope, "expected_scope": expected_scope, "verified": verified, "url": current_url}))
    if not verified:
        raise SystemExit(2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="action", required=True)
    worker = subcommands.add_parser("serve", help="serve the page over an inherited socket")
    worker.add_argument("--fd", type=int, required=True)
    sign_in = subcommands.add_parser("login", help="open a browser (or headless QR capture) for messenger login")
    sign_in.add_argument("--timeout", type=float, default=900)
    sign_in.add_argument("--headless", action="store_true", help="run headless and save QR screenshots")
    sign_in.add_argument("--qr-image", type=Path, help="path for headless login QR screenshot")
    exporter = subcommands.add_parser("export-session", help="export cookies and localStorage from a logged-in profile")
    exporter.add_argument("--timeout", type=float, default=45)
    exporter.add_argument("--output", required=True, help="output JSON path or '-' for stdout")
    importer = subcommands.add_parser("import-session", help="import cookies and localStorage into a profile and verify")
    importer.add_argument("--timeout", type=float, default=45)
    importer.add_argument("--input", required=True, help="input JSON path or '-' for stdin")
    for command in (worker, sign_in, exporter, importer):
        command.add_argument("--profile", type=Path, required=True)
        command.add_argument("--url", required=True)
    args = parser.parse_args()
    actions = {"serve": serve, "login": login, "export-session": export_session, "import-session": import_session}
    asyncio.run(actions[args.action](args))


if __name__ == "__main__":
    main()
