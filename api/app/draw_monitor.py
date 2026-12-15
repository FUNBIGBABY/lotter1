"""One low-frequency loopback publisher. Page reads never make external requests."""

from contextlib import contextmanager
from datetime import datetime
from threading import Event, Lock, Thread

from .db_draws import read_snapshot, write_snapshot
from .draw_status import DrawUpdate
from .live_draws import combine, next_check
from .models import BEIJING
from .official_sources import fetch
from .source import Feed


def _now():
    return datetime.now(BEIJING)


class DrawMonitor:
    def __init__(self, cluster, download=fetch, clock=_now):
        self.cluster = cluster
        self.download = download
        self.clock = clock
        self._lock = Lock()
        self._running = Lock()
        with cluster.connect("shicai_reader") as conn, conn.transaction():
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            self._current = read_snapshot(conn)
        self._status = self._summary("waiting", [], None,
                                     self._current.published_at if self._current else None)
        self.feed = Feed("snapshot", self.snapshot, self.clock)

    def _summary(self, status, issues, checked, success):
        snapshot = self._current
        verified = [r.code for r in snapshot.issues if r.result_state == "verified"] if snapshot else []
        return DrawUpdate(
            generation=snapshot.generation if snapshot else 0, latest_code=verified[-1] if verified else None,
            verified_count=len(verified), checked_at=checked, last_success_at=success,
            next_check_at=next_check(checked, status == "offline") if checked else None,
            status=status, issues=issues,
        )

    def status(self):
        with self._lock:
            return self._status.model_copy(deep=True)

    def snapshot(self):
        with self._lock:
            if self._current is None:
                raise ValueError("尚无已核实的真实开奖")
            return self._current

    def _publish(self, pages, approval):
        # No database lease during downloads. Publish issues, results, revisions
        # and the generation in one transaction. Swap the read cache only after commit.
        with self.cluster.connect("shicai_sync") as conn, conn.transaction():
            conn.execute("SELECT pg_advisory_xact_lock(1936222563, 2)")
            before = read_snapshot(conn)
            now = conn.execute("SELECT clock_timestamp()").fetchone()[0].astimezone(BEIJING)
            current, issues = combine(before, pages, now, approval)
            if current != before:
                write_snapshot(conn, current)
        return current, issues

    def check(self, approval=None):
        if not self._running.acquire(blocking=False):
            return False
        try:
            with self._lock:
                previous = self._status
                if approval and (not self._current or approval.generation != self._current.generation
                                 or not approval.reason.strip() or len(approval.reason) > 256
                                 or not any(row.code == approval.code and row.result_state == "review"
                                            for row in self._current.issues)):
                    return False
                self._status = previous.model_copy(update={"status": "updating"})
            try:
                current, warnings = self._publish(self.download(), approval)
            except Exception:
                # Never expose the exception, raw HTML, DSN or a source's error page.
                with self._lock:
                    self._status = self._summary("offline", ["本次未能完成双源核验，稍后自动重试"],
                                                 self.clock(), previous.last_success_at)
                return False
            stamp = self.clock()
            with self._lock:
                self._current = current
                self._status = self._summary("review" if warnings else "ok", warnings, stamp, stamp)
            return True
        finally:
            self._running.release()

    @contextmanager
    def scheduled(self):
        stop = Event()

        def run():
            while not stop.is_set():
                due = self.status().next_check_at
                if due is None or self.clock() >= due:
                    if not self.check():
                        stop.wait(5)
                    continue
                # Check again on wake from sleep or after a clock change.
                stop.wait(max(1, min(60, (due - self.clock()).total_seconds())))

        thread = Thread(target=run, name="ssq-history", daemon=True)
        thread.start()
        try:
            yield
        finally:
            stop.set()
            thread.join()
