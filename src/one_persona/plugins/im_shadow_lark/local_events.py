"""One im-shadow subscription for live delivery, one background pass for missed history."""
from contextlib import ExitStack, closing
from dataclasses import dataclass, field
import sqlite3
import sys
from threading import Event, Thread
import time

import one_persona.storage.account_watch as watch
from one_persona.orchestration.scenarios.agent import now_ms
from one_persona.storage.history_watch import open_checkpoint
from one_persona.context_gateway.daemon import web_id


@dataclass
class Recovery:
    stack: ExitStack
    db: sqlite3.Connection
    scans: dict = field(default_factory=dict)
    next_scan: float = 0


class LocalEvents:
    def __init__(self, dashboard):
        self.dashboard = dashboard
        self.ack = None
        self.stopped = Event()
        self.wake = Event()
        self.recovery = {}
        self.thread = Thread(target=self.run, name="persona-history-recovery", daemon=True)
        self.last_poll = 0

    def running(self):
        return self.thread.is_alive() and time.monotonic() - self.last_poll < 15

    def accept(self, event, received):
        chat, mid = event.get("chat_id"), event.get("message_id")
        board = self.dashboard
        if not web_id(chat) or not web_id(mid) or (not board.account and chat not in board.chat_ids):
            return False
        change = next((kind for flag, kind in watch.MESSAGE_CHANGES if event.get(flag)), None)
        if change:
            revision = f"edited/{event.get('updated_at') or 0}" if change == "edited" else change
            event_id = f"message.updated/{chat}/{mid}/{revision}"
            kind = "message.updated"
        else:
            # Same identity as history_watch.deliver_pending, including thread replies.
            event_id, kind = f"message.created/{chat}/{mid}", "message.created"
        body = event.get("message")
        if not isinstance(body, dict) and not change:
            body = board.read({"method": "message", "chat": chat, "id": mid})["message"]
        if change in ("recalled", "deleted"):
            body = {"is_" + change: True}
        board.record({**event, "type": kind, "event_id": event_id, "message": body},
                     received, time.perf_counter())
        return True

    def finish(self, batch, received):
        if batch.get("dropped"):
            self.dashboard.record({"type": "watch.gap", "event_id": "watch.gap/" + batch["batch_id"]},
                                  received, time.perf_counter())
        if batch.get("started") or batch.get("dropped") or batch.get("recovery"):
            self.wake.set()
        self.ack = batch.get("batch_id")
        self.last_poll = time.monotonic()

    def close(self):
        self.stopped.set()
        self.wake.set()
        if self.thread.is_alive():
            self.thread.join(timeout=5)

    def recover(self, chat):
        board = self.dashboard
        state = self.recovery.get(chat)
        if state is None:
            path = board.checkpoint(chat)
            scope = board.scope if chat is None else f"{board.scope}/chat/{chat}"
            with ExitStack() as stack:
                stack.enter_context(watch.lock_state(path))
                db = stack.enter_context(closing(open_checkpoint(path)))
                watch.initialize_account(db, scope, chat)
                state = self.recovery[chat] = Recovery(stack.pop_all(), db)
        db = state.db
        if time.monotonic() >= state.next_scan:
            if state.next_scan and chat is not None:
                preview = watch.read_scoped_chat(board.read, chat)
                with db:
                    watch.record_previews(db, [preview])
            else:
                watch.reconcile_feed(db, board.read, chat)
            state.next_scan = time.monotonic() + (60 if chat is None else 20)
        watch.process_pending_pushes(db, board.read, chat)
        watch.recover_history(db, board.read, 50, state.scans, include_message=True)
        watch.deliver_account(db, lambda event: board.record(event, now_ms(), time.perf_counter()),
                              message_lookup=board.read)
        watch.recover_unverified_history(db, board.read, include_message=True)
        watch.scan_thread_catalog(db, board.read)

    def run(self):
        try:
            while not self.stopped.is_set():
                targets = (None,) if self.dashboard.account else self.dashboard.chat_ids
                for key in self.recovery.keys() - set(targets):
                    self.recovery.pop(key).stack.close()
                if self.wake.is_set():
                    self.wake.clear()
                    for state in self.recovery.values():
                        state.next_scan = 0
                for chat in targets:
                    if self.stopped.is_set():
                        return
                    try:
                        self.recover(chat)
                    except (OSError, KeyError, ValueError, sqlite3.Error) as error:
                        print(f"History recovery retry: {error}", file=sys.stderr, flush=True)
                self.wake.wait(3)
        finally:
            for state in self.recovery.values():
                state.stack.close()
            self.recovery.clear()
