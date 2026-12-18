"""Stable IDs for delivered tickets. A lookup or an explanation never creates a version."""

from collections import OrderedDict
from threading import Lock
from uuid import UUID, uuid4, uuid5

from .assistant_models import PlanIdentity, SuggestionResult
from .service import ApiError


def first_plan(result: SuggestionResult, set_id: UUID) -> PlanIdentity | None:
    count = 1 if result.candidate else len(result.candidates or [])
    if not count:
        return None
    return PlanIdentity(set_id=set_id, ticket_ids=[uuid5(set_id, f"ticket:{i}") for i in range(count)],
                        revision=1, parent_revision=None)


def ordinary_plan(result: SuggestionResult, conversation: UUID, version: int) -> PlanIdentity | None:
    # The reply ID survives archive pagination and backup restore. A new turn
    # that reuses an ordinal after a rollback still gets a different identity.
    return first_plan(result, uuid5(conversation, f"plan:{version}:{result.request_id}"))


def revision(parent: PlanIdentity, latest: int) -> PlanIdentity:
    if parent.revision > latest or len(parent.ticket_ids) != 1:
        raise expired()
    return PlanIdentity(set_id=parent.set_id, ticket_ids=parent.ticket_ids, revision=latest + 1,
                        parent_revision=parent.revision)


def expired() -> ApiError:
    return ApiError(409, "REFERENCE_UNAVAILABLE", "原注版本不可用，请重新选择当前对话中的方案")


class TemporaryVersions:
    """Only anonymous counters for editable temporary sets. No tickets or transcripts."""

    def __init__(self):
        self._lock = Lock()
        self._latest: OrderedDict[UUID, int] = OrderedDict()

    def check(self, parent: PlanIdentity) -> None:
        with self._lock:
            if self._latest.get(parent.set_id, 0) < parent.revision:
                raise expired()

    def assign(self, result: SuggestionResult, parent: PlanIdentity | None, *, editable: bool) -> None:
        with self._lock:
            if parent is not None:
                # Even a second edit branching off the first version gets its
                # own number. Never restart numbering for an evicted set.
                result.plan = revision(parent, self._latest.get(parent.set_id, 0))
            else:
                result.plan = first_plan(result, uuid4())
            if editable and result.plan and result.candidate and not result.simulated:
                self._latest[result.plan.set_id] = result.plan.revision
                self._latest.move_to_end(result.plan.set_id)
                if len(self._latest) > 512:
                    self._latest.popitem(last=False)
