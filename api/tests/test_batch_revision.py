"""AI09. Local edits, immutable batch history and publication guards without a database or provider."""

from datetime import datetime, timezone
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.assistant_models import Candidate, SolveResult, SuggestionDraft, SuggestionInput, SuggestionResult
from app.auth_store import AuthError
from app.batch_revision import revise_turn
from app.conversation_models import BatchRevision, ConversationTurn
from app.conversation_store import ConversationStore, LABELS, read_turn
from app.plan_identity import ordinary_plan
from app.preference_models import MemoryUse
from app.service import ApiError

USER, THREAD = uuid4(), uuid4()
BLUE = dict(color="blue", remove=5, replace_with=9)
RED = dict(color="red", remove=10, replace_with=20)


def draft(lock=(), exclude=(), blues=()):
    pick = dict(reds=list(lock), blue=None)
    return SuggestionDraft(pick=pick, locked=pick, excluded=dict(reds=list(exclude), blues=list(blues)))


def root(action="ask"):
    fields = dict(action=action, issue="2026146", generation=4, draft_version=7,
                  from_issue="2026144", to_issue="2026145")
    data = SuggestionInput(**fields, count=3, draft=draft([1], [31], [15]))
    draws = [[8, 18, 19, 20, 21, 32], [22, 23, 24, 25, 26, 27]]
    stats = dict(sample_size=2, red_counts=[sum(n in row for row in draws) for n in range(1, 34)],
                 blue_counts=[int(n in (4, 10)) for n in range(1, 17)])
    rules = [
        dict(kind="odd", values=[3], target=2, soft=False),
        dict(kind="overlap", values=[1], target=0, soft=False),
        dict(kind="distinct_blue", values=[], target=0, soft=False),
        dict(kind="avoid_previous", values=[], target=0, soft=False),
        dict(kind="frequency", values=[1, 1], target=2, soft=False),
        dict(kind="keep_blue", values=[9], target=2, soft=True),
    ]
    receipt = SolveResult(spec=dict(count=3, rules=rules), previous_issue="2026145",
                          previous=dict(reds=draws[1], blue=10), requests=2, fallback=True,
                          met=[True] * 5 + [False])
    picks = [Candidate(reds=[1, 2, 3, 4, 5, 6], blue=3), Candidate(reds=[1, 8, 9, 10, 11, 12], blue=5),
             Candidate(reds=[1, 13, 14, 15, 16, 17], blue=7)]
    card = SuggestionResult(**fields, request_id=uuid4(), source="snapshot", simulated=False,
                            statistics=stats, candidate=None, candidates=picks, explanation="原版已核验。",
                            solve_result=receipt if action == "ask" else None)
    card.plan = ordinary_plan(card, THREAD, 1)
    return ConversationTurn(version=1, label=LABELS[action], suggestion=data, result=card)


def change(source, *, base=None, current=None, edit=BLUE, restore=None):
    return BatchRevision(conversation_id=THREAD, base_version=base or source.version, issue=source.result.issue,
                         generation=source.result.generation, source_version=source.version,
                         source_plan=source.result.plan, current=current or draft(),
                         **(dict(restore_version=restore.version) if restore else dict(position=2, edit=edit)))


def apply(source, *, latest=None, restore=None, **kwargs):
    return revise_turn(change(source, restore=restore, **kwargs), source,
                       latest or source.result.plan, restore, uuid4())


@pytest.mark.parametrize("invalid", [
    dict(position=n) for n in (0, -1, 4, 6, "2", 2.0, True, None)
] + [
    dict(edit=None), dict(restore_version=1), dict(edit=None, position=None), dict(source_version=3),
    dict(edit=None, position=None, restore_version=1), dict(edit=None, position=None, restore_version=3),
    dict(generation=0), dict(base_version=True), dict(base_version=2**53 - 1), dict(conversation_id="unknown"),
    dict(issue=""),
    dict(edit=dict(color="red", remove=3)), dict(edit=dict(BLUE, remove=17)), dict(edit=dict(BLUE, replace_with=17)),
    dict(edit=dict(BLUE, replace_with=5)), dict(edit=dict(BLUE, replace_with=False)), dict(edit=dict(RED, remove=0)),
    dict(edit=dict(RED, replace_with=34)), dict(edit=dict(RED, color="green")), dict(edit=dict(RED, position=2)),
    dict(current=draft().model_dump() | {"pick": dict(reds=[3], blue=None)}),
    dict(candidates=[]), dict(message="不要上传原文"), dict(agent_mode="smart"), dict(solve_spec=None),
])
def test_strict_delta_or_restore_only(invalid):
    payload = change(root(), base=2).model_dump()
    with pytest.raises(ValidationError):
        BatchRevision.model_validate(payload | invalid)


@pytest.mark.parametrize("ids", [[uuid4()], [USER, USER], [uuid4() for _ in range(6)]])
def test_only_independent_multi_ticket_ids(ids):
    payload = change(root()).model_dump()
    payload["source_plan"]["ticket_ids"] = ids
    payload["position"] = 1
    with pytest.raises(ValidationError):
        BatchRevision.model_validate(payload)


def test_source_revision_cannot_exceed_the_ordinal_of_its_message():
    payload = change(root(), base=7).model_dump()
    payload["source_plan"].update(revision=2, parent_revision=1)
    with pytest.raises(ValidationError):
        BatchRevision.model_validate(payload)


@pytest.mark.parametrize("action", ["ask", "complete", "suggest"])
@pytest.mark.parametrize("edit", [BLUE, RED])
def test_confirmed_edit_preserves_every_other_ball_and_the_frozen_sample(action, edit):
    source = root(action)
    before = source.model_dump_json()
    revised = apply(source, base=7, edit=edit)
    assert source.model_dump_json() == before
    card, original = revised.result, source.result
    assert revised.version == 8 and revised.suggestion == source.suggestion
    assert card.plan.set_id == original.plan.set_id and card.plan.ticket_ids == original.plan.ticket_ids
    assert card.plan.revision == 2 and card.plan.parent_revision == 1 and card.request_id != original.request_id
    assert card.candidates[::2] == original.candidates[::2]
    expected = Candidate(reds=[1, 8, 9, 11, 12, 20], blue=5) if edit == RED else Candidate(
        reds=[1, 8, 9, 10, 11, 12], blue=9)
    assert card.candidates[1] == expected
    assert "第 2 注" in card.explanation and card.statistics == original.statistics
    if action == "ask":
        receipt = card.solve_result
        assert receipt.spec == original.solve_result.spec and receipt.previous == original.solve_result.previous
        assert receipt.requests == 0 and not receipt.fallback
        assert receipt.met == [True] * 5 + [edit == BLUE]
    else:
        assert card.solve_result is None


@pytest.mark.parametrize("edit", [
    dict(BLUE, replace_with=3),  # group-wide unique blues
    dict(BLUE, replace_with=10),  # same colour as the preceding draw
    dict(BLUE, replace_with=15),  # original chart exclusion
    dict(RED, replace_with=14),  # second and third now share two reds
    dict(RED, replace_with=19),  # target parity
    dict(RED, replace_with=22),  # previous draw
    dict(RED, remove=8, replace_with=30),  # no qualifying red remains in the saved sample
    dict(RED, remove=1, replace_with=19),  # original lock
])
def test_conflict_is_checked_against_all_original_rules(edit):
    with pytest.raises(ApiError, match="BATCH_CONFLICT"):
        apply(root(), edit=edit)


def test_plain_batch_distinctness_and_completion_constraints_apply_without_a_solver():
    source = root("complete")
    source.result.candidates[0].reds = source.result.candidates[1].reds.copy()
    source.suggestion.draft.pick.reds = [1, 8]
    source.result.candidates[2].reds = [1, 8, 14, 15, 16, 17]
    for edit in (dict(BLUE, replace_with=3), dict(RED, remove=8), dict(RED, remove=1), dict(BLUE, replace_with=15)):
        with pytest.raises(ApiError, match="BATCH_CONFLICT"):
            apply(source, edit=edit)


@pytest.mark.parametrize("current", [draft([8]), draft(exclude=[14]), draft(blues=[3]), draft(blues=[9])])
def test_current_chart_checks_include_the_unchanged_tickets(current):
    with pytest.raises(ApiError, match="BATCH_CONFLICT"):
        apply(root(), current=current)


def test_branch_undo_and_restore_are_new_versions_with_their_own_direct_parents():
    initial = root()
    child = apply(initial)
    branch = apply(initial, latest=child.result.plan, base=5, edit=RED)
    assert (branch.version, branch.result.plan.revision, branch.result.plan.parent_revision) == (6, 3, 1)
    undo = apply(branch, restore=initial)
    assert undo.result.candidates == initial.result.candidates != child.result.candidates
    assert (undo.result.plan.revision, undo.result.plan.parent_revision) == (4, 3)
    assert undo.result.solve_result.met == initial.result.solve_result.met
    assert undo.result.solve_result.requests == 0 and initial.result.solve_result.requests == 2
    restored = apply(undo, restore=child)
    assert (restored.result.plan.revision, restored.result.plan.parent_revision) == (5, 4)
    assert restored.result.candidates == child.result.candidates and all(restored.result.solve_result.met)
    with pytest.raises(ApiError, match="BATCH_CONFLICT"):
        apply(undo, restore=initial)  # distinct revision, identical numbers
    with pytest.raises(ApiError, match="BATCH_CONFLICT"):
        apply(child, restore=initial, current=draft(blues=[5]))


@pytest.mark.parametrize("edit", [dict(BLUE, remove=6), dict(RED, remove=3), dict(RED, replace_with=8)])
def test_stale_or_duplicate_ball_is_not_silently_replaced(edit):
    with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
        apply(root(), edit=edit)


@pytest.mark.parametrize("target", ["source", "restore", "latest"])
@pytest.mark.parametrize("problem", ["order", "group", "version"])
def test_source_restore_and_latest_must_belong_to_the_same_ordered_group(target, problem):
    initial = root()
    child = apply(initial)
    request = change(child, restore=initial).model_copy(deep=True)
    latest = child.result.plan.model_copy(deep=True)
    turn = initial if target == "restore" else child
    plan = latest if target == "latest" else turn.result.plan
    if problem == "order":
        plan.ticket_ids.reverse()
    elif problem == "group":
        plan.set_id = uuid4()
    elif target == "latest":
        latest = initial.result.plan
    else:
        turn.version += 1
    with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
        revise_turn(request, child, latest, initial, uuid4())


@pytest.mark.parametrize("target", ["source", "restore"])
@pytest.mark.parametrize("field,code", [("issue", "STALE_ISSUE"), ("generation", "STALE_GENERATION"),
                                        ("memory", "REFERENCE_UNAVAILABLE")])
def test_noncurrent_or_preference_backed_sources_are_read_only(target, field, code):
    initial = root("suggest")
    child = apply(initial)
    request = change(child, restore=initial)
    turn = initial if target == "restore" else child
    if field == "memory":
        turn.memory = MemoryUse(version=1, applied=[], skipped=[])
    else:
        setattr(turn.result, field, "2026147" if field == "issue" else 5)
    with pytest.raises(ApiError, match=code):
        revise_turn(request, child, child.result.plan, initial, uuid4())


def rows(turn, raw=None):
    v, card = turn.version, turn.result
    return [(2 * v - 1, "user", turn.label, card.issue, None),
            (2 * v, "assistant", card.explanation, card.issue, raw or turn.model_dump_json())]


def database(source, *, restore=None, legacy=False, current=(4, True), version=None):
    sheets = MagicMock()
    conn = sheets._transaction.return_value.__enter__.return_value
    header = (THREAD, "三注方案", version or source.version + 1, datetime.now(timezone.utc))
    latest = None if legacy else (source.result.plan.model_dump_json(),)
    conn.execute.return_value.fetchone.side_effect = [header, latest, current]
    raw = source.model_dump_json(exclude={"result": {"plan"}}) if legacy else None
    conn.execute.return_value.fetchall.side_effect = [rows(source, raw)] + ([rows(restore)] if restore else [])
    return ConversationStore(sheets, USER, live_personal=True), conn


@pytest.mark.parametrize("legacy", [True, False])
def test_store_scopes_both_reads_and_appends_only_an_immutable_message_pair(legacy):
    initial = root()
    source, restore = (initial, None) if legacy else (apply(initial), initial)
    store, conn = database(source, restore=restore, legacy=legacy)
    key, guard = uuid4(), MagicMock()
    result = store.revise(change(source, restore=restore), key, guard)
    guard.assert_called_once_with()
    assert result.request_id == result.turn.result.request_id == key
    assert result.conversation.version == result.turn.version == source.version + 1
    assert result.turn.result.plan.set_id == initial.result.plan.set_id
    assert result.turn.result.plan.revision == source.result.plan.revision + 1
    calls = conn.execute.call_args_list
    assert calls[0].args[1] == (USER, THREAD)
    assert calls[1].args[1] == (USER, THREAD, 2 * source.version - 1, 2 * source.version)
    if restore:
        assert calls[2].args[1] == (USER, THREAD, 1, 2)
        assert result.turn.result.candidates == initial.result.candidates
    assert calls[2 + int(bool(restore))].args[1] == (USER, THREAD, str(initial.result.plan.set_id))
    sql, params = calls[-1].args
    assert "INSERT INTO shicai.message" in sql
    assert params[:3] == (USER, THREAD, result.turn.version * 2 - 1)
    assert params[6:9] == (USER, THREAD, result.turn.version * 2)
    assert not any(word in params[-1] for word in ("consent", "source_plan", "restore_version", "agent_mode", "edit"))
    assert read_turn(*rows(result.turn, params[-1]), result.turn.version) == result.turn


@pytest.mark.parametrize("code", ["VERSION_CONFLICT", "STALE_ISSUE", "STALE_GENERATION", "SESSION_CHANGED",
                                   "CONVERSATION_UNAVAILABLE"])
def test_write_guard_rollback_paths_never_insert_tickets(code):
    source = root()
    current = {"STALE_ISSUE": (4, False), "STALE_GENERATION": (5, True)}.get(code, (4, True))
    if code == "CONVERSATION_UNAVAILABLE":
        source.result.solve_result.met[-1] = True
    store, conn = database(source, version=3 if code == "VERSION_CONFLICT" else 2, current=current)

    def guard():
        if code == "SESSION_CHANGED":
            raise AuthError(code)

    with pytest.raises(AuthError if code == "SESSION_CHANGED" else ApiError, match=code):
        store.revise(change(source), uuid4(), guard)
    assert all("INSERT" not in call.args[0] for call in conn.execute.call_args_list)


def test_history_rejects_paid_usage_on_local_revisions_and_forbids_non_personal_writes():
    source = root()
    child = apply(source)
    child.result.solve_result.requests = 2
    with pytest.raises(ApiError, match="CONVERSATION_UNAVAILABLE"):
        read_turn(*rows(child), 2)
    sheets = MagicMock()
    with pytest.raises(ApiError, match="CONVERSATION_UNAVAILABLE"):
        ConversationStore(sheets, USER).revise(change(source), uuid4(), lambda: None)
    sheets._transaction.assert_not_called()
