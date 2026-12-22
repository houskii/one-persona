"""Confirm accepted writes against one account's desktop mirror, without re-sending."""

from concurrent.futures import Future
from contextlib import closing
from dataclasses import dataclass, field
import sqlite3
from threading import Condition, Thread
import time


@dataclass
class Pending:
    request: dict
    deadline: float
    answer: Future = field(default_factory=Future)


class ReceiptQueue:
    """One consumer checks all outstanding writes on the same read-only connection per pass."""

    def __init__(self, connect, lock, account, *, timeout=5.0):
        self.connect = connect
        self.lock = lock
        self.account = account
        self.timeout = timeout
        self.condition = Condition()
        self.pending = []
        self.stopped = False
        self.worker = Thread(target=self._consume, name="persona-receipts", daemon=True)
        self.worker.start()

    def close(self):
        with self.condition:
            self.stopped = True
            self.condition.notify_all()
        self.worker.join(timeout=2)

    def confirm(self, request):
        # The queue never needs message text, cookies, or a gateway client.
        keys = ("chat", "request_id", "to", "thread", "message", "type", "remove")
        job = Pending({k: request[k] for k in keys if k in request}, time.monotonic() + self.timeout)
        # cid is not indexed on desktop. Bound new writes using the indexed
        # creation time, but leave explicit historical receipt checks unrestricted.
        if request.get("method") in ("send", "reply"):
            job.request["since"] = int(time.time()) - 3600
        with self.condition:
            if self.stopped:
                return {"status": "unconfirmed", "reason": "service_stopped"}
            self.pending.append(job)
            self.condition.notify()
        try:
            return job.answer.result(timeout=self.timeout + 0.1)
        except TimeoutError:
            return {"status": "unconfirmed", "reason": "receipt_timeout"}

    def _consume(self):
        while True:
            with self.condition:
                self.condition.wait_for(lambda: self.pending or self.stopped)
                if self.stopped:
                    for job in self.pending:
                        job.answer.set_result({"status": "unconfirmed", "reason": "service_stopped"})
                    self.pending.clear()
                    return
                batch = self.pending.copy()
            try:
                with self.lock, closing(self.connect()) as db:
                    for job in batch:
                        try:
                            result = self._lookup(db, job.request)
                        except (sqlite3.Error, ValueError, OverflowError):
                            continue
                        if result:
                            job.answer.set_result(result)
            except (sqlite3.Error, OSError):
                # A mirror refresh can briefly interrupt a read. Keep the original deadline.
                pass
            with self.condition:
                now = time.monotonic()
                for job in batch:
                    if not job.answer.done() and now >= job.deadline:
                        job.answer.set_result({"status": "unconfirmed", "reason": "receipt_timeout"})
                self.pending = [job for job in self.pending if not job.answer.done()]
                if self.pending:
                    self.condition.wait(max(0, min(0.2, self.pending[0].deadline - now)))

    def _lookup(self, db, request):
        if not self.account.isdigit():
            return None
        if "message" in request:
            present = db.execute(
                "SELECT 1 FROM reactions WHERE message_id=? AND chatter_id=? AND type_=?",
                (int(request["message"]), int(self.account), request["type"]),
            ).fetchone() is not None
            if present != bool(request.get("remove")):
                return {"status": "read_back_verified"}
            return None
        row = db.execute(
            "SELECT id, chat_id, from_id, root_id, parent_id, thread_id FROM messages "
            "WHERE cid=? AND chat_id=? AND from_id=? AND create_time>=? LIMIT 1",
            (request["request_id"], int(request["chat"]), int(self.account), request.get("since", 0)),
        ).fetchone()
        if not row:
            return None
        thread, target = request.get("thread"), request.get("to")
        parent, root, actual_thread = str(row["parent_id"]), str(row["root_id"]), str(row["thread_id"])
        # For a quote of a reply, desktop may store the target as the new
        # root/thread and the prior thread as parent. Require the entire pair.
        standard = (not thread or actual_thread == thread) and (not target or parent == target)
        nested = bool(thread and target and root == actual_thread == target and parent == thread)
        if not (standard or nested):
            return None
        return {
            "status": "read_back_verified", "operation": "SEND_MESSAGE_V2",
            "request_id": request["request_id"], "message_id": str(row["id"]),
            "sender_id": str(row["from_id"]), "chat_id": str(row["chat_id"]),
            "parent_id": str(row["parent_id"]) if row["parent_id"] else None,
            "root_id": str(row["root_id"]) if row["root_id"] else None,
        }
