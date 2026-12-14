"""Project a private snapshot onto the public history at a single server instant."""

from datetime import datetime

from .models import MAX_HISTORY, Issue, Problem, Record, ReplayTarget, Snapshot


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, retryable: bool = False):
        self.status = status
        self.problem = Problem(code=code, message=message, retryable=retryable)


def public_issue(record: Record, gap: bool) -> Issue:
    # A disputed revision remains in the archive, never in the public result.
    result = record.revisions[-1] if record.result_state == "verified" else None
    verified = record.schedule_state == "verified"
    return Issue(
        code=record.code, draw_date=record.draw_date, previous_code=None if gap else record.previous_code,
        gap_before=gap, schedule_state=record.schedule_state,
        selection_from=record.selection_from if verified else None,
        cutoff_at=record.cutoff_at if verified else None, result_state=record.result_state,
        version=result.version if result else None,
        result_checked_at=result.checked_at if result else None,
        reds=result.reds if result else [], blue=result.blue if result else None,
    )


def replay_target(issue: Issue) -> ReplayTarget:
    return ReplayTarget(code=issue.code, draw_date=issue.draw_date,
                        previous_code=issue.previous_code, gap_before=issue.gap_before)


class View:
    def __init__(self, snapshot: Snapshot, now: datetime):
        if snapshot.published_at > now:
            raise ApiError(503, "SNAPSHOT_UNAVAILABLE", "快照时间晚于服务时间，请稍后重试", True)
        self.generation = snapshot.generation
        self.now = now
        self.current: Issue | None = None
        self.history: list[Issue] = []
        for index, record in enumerate(snapshot.issues):
            verified = record.schedule_state == "verified"
            closed = record.sealed_at is not None or (verified and now >= record.cutoff_at)
            gap = index > 0 and (not self.history or record.previous_code != self.history[-1].code)
            if closed:
                self.history.append(public_issue(record, gap))
            elif verified and record.selection_from <= now and record.result_state == "pending":
                self.current = public_issue(record, gap)

    def _require_generation(self, generation: int) -> None:
        if generation != self.generation:
            raise ApiError(409, "STALE_GENERATION", "开奖数据已更新，请重新读取期次", True)

    def select(self, start: str, end: str, generation: int) -> list[Issue]:
        self._require_generation(generation)
        positions = {d.code: i for i, d in enumerate(self.history)}
        if start not in positions or end not in positions:
            raise ApiError(404, "UNKNOWN_ISSUE", "所选期号不在可查历史范围内")
        left, right = positions[start], positions[end]
        if left > right:
            raise ApiError(400, "INVALID_RANGE", "起始期不能晚于结束期")
        if right - left >= MAX_HISTORY:
            raise ApiError(400, "RANGE_TOO_LARGE", "单次最多查询 100 期")
        return self.history[left:right + 1]

    def _replay_index(self, target: str) -> int:
        # Snapshot validates strictly increasing sort_key. Codes are opaque,
        # and the bounded latest window may not even contain this target.
        for index, issue in enumerate(self.history):
            if issue.code == target and issue.result_state == "verified":
                return index
        raise ApiError(404, "UNKNOWN_ISSUE", "所选期号暂不可回放")

    def replay_history(self, target: str) -> tuple[ReplayTarget, list[Issue]]:
        stop = self._replay_index(target)
        return replay_target(self.history[stop]), self.history[max(0, stop - MAX_HISTORY):stop]

    def reveal(self, target: str, generation: int) -> tuple[Issue, ReplayTarget | None]:
        self._require_generation(generation)
        index = self._replay_index(target)
        draw = self.history[index]
        # Do not jump past a missing or disputed result to a later verified draw.
        if index + 1 < len(self.history):
            following = self.history[index + 1]
            if following.previous_code == target and following.result_state == "verified":
                return draw, replay_target(following)
        return draw, None
