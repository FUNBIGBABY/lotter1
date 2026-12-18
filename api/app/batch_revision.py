"""Build a local batch revision entirely from authenticated conversation snapshots."""

from uuid import UUID

from .assistant_models import Candidate, PlanIdentity, SuggestionDraft, distinct
from .conversation_models import BatchRevision, ConversationTurn
from .plan_identity import expired
from .service import ApiError
from .solve_engine import stored_outcomes


def _allowed(draft: SuggestionDraft, pick: Candidate) -> bool:
    return (set(draft.pick.reds).issubset(pick.reds) and draft.pick.blue in (None, pick.blue)
            and set(draft.excluded.reds).isdisjoint(pick.reds) and pick.blue not in draft.excluded.blues)


def _check_source(turn: ConversationTurn, change: BatchRevision) -> None:
    card = turn.result
    plan, expected = card.plan, change.source_plan
    if (not plan or not card.candidates or turn.memory or card.source != "snapshot"
            or not turn.suggestion.draft or plan.set_id != expected.set_id or plan.ticket_ids != expected.ticket_ids):
        raise expired()
    if card.issue != change.issue:
        raise ApiError(409, "STALE_ISSUE", "只能修改当前期的方案")
    if card.generation != change.generation:
        raise ApiError(409, "STALE_GENERATION", "开奖数据已更新，原方案仅供查看")


def _replace(picks: list[Candidate], change: BatchRevision) -> str:
    edit = change.edit
    index = change.position - 1
    old = picks[index]
    if edit.color == "blue":
        if old.blue != edit.remove:
            raise expired()
        picks[index] = Candidate(reds=old.reds, blue=edit.replace_with)
        color = "蓝"
    else:
        if edit.remove not in old.reds or edit.replace_with in old.reds:
            raise expired()
        picks[index] = Candidate(reds=sorted((set(old.reds) - {edit.remove}) | {edit.replace_with}), blue=old.blue)
        color = "红"
    return f"第 {index + 1} 注{color}球由 {edit.remove:02} 改为 {edit.replace_with:02}，其他号码未变。"


def revise_turn(change: BatchRevision, source: ConversationTurn, latest: PlanIdentity,
                restore: ConversationTurn | None, request_id: UUID) -> ConversationTurn:
    _check_source(source, change)
    plan = change.source_plan
    if (source.version != change.source_version or source.result.plan != plan or latest.set_id != plan.set_id
            or latest.ticket_ids != plan.ticket_ids or latest.revision < plan.revision
            or (restore is None) != (change.restore_version is None)):
        raise expired()

    # A restore is a new child of the version being undone. The restored
    # numbers must pass the same rules as an explicit one-ball replacement.
    turn = source.model_copy(deep=True)
    card = turn.result
    if restore is not None:
        _check_source(restore, change)
        if restore.version != change.restore_version or restore.result.plan.revision > latest.revision:
            raise expired()
        card.candidates = list(restore.result.candidates)
        card.explanation = f"已恢复第 {restore.result.plan.revision} 版的整组号码，原版本仍保留。"
    else:
        card.explanation = _replace(card.candidates, change)
    try:
        if card.candidates == source.result.candidates:
            raise ValueError
        for pick in distinct(card.candidates):
            if not _allowed(turn.suggestion.draft, pick) or not _allowed(change.current, pick):
                raise ValueError
        if card.solve_result:
            card.solve_result.met = stored_outcomes(turn.suggestion, card)
            card.solve_result.requests = 0
            card.solve_result.fallback = False
    except ValueError:
        raise ApiError(409, "BATCH_CONFLICT", "号码重复或与条件冲突，请重新核对方案") from None
    turn.version = change.base_version + 1
    card.request_id = request_id
    card.plan = PlanIdentity(set_id=plan.set_id, ticket_ids=plan.ticket_ids, revision=latest.revision + 1,
                             parent_revision=plan.revision)
    return turn
