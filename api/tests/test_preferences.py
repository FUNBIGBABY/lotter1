"""I05 account-only, explicitly versioned memory. Real transaction races run in rehearse_preferences."""

from contextlib import nullcontext
from unittest.mock import Mock, patch

import httpx
import pytest
from pydantic import ValidationError

from app.assistant_models import SuggestionInput
from app.conversation_models import ConversationTurn
from app.conversation_store import ConversationStore, read_turn
from app.main import create_app
from app.preference_models import MemoryUse, Preference, PreferenceState, PreferenceUpdate, apply_preferences
from app.preferences import PreferenceStore
from app.service import ApiError
from app.sheet_store import SheetError
from app.source import sample_feed
from tests.test_conversations import (CHAT, DATA, DRAFT, EMPTY, NEW, ORIGIN, PICK, QUOTA, TEMP, USER,
                                      anyio_backend, body, error, send, trial)

pytestmark = pytest.mark.anyio
PREFS = "me/preferences"


def rule(num, choice="keep", color="red"):
    return dict(color=color, num=num, choice=choice)


@pytest.mark.parametrize("change", [
    {}, {"enabled": None}, {"enabled": "true"}, {"enabled": 1}, {"items": None},
    {"enabled": True, "items": []}, {"enabled": False, "items": None},
    {"items": [], "enabled": None}, {"items": [], "user_id": str(USER.user_id)},
    {"items": [rule(1) | {"birthday": "2001-01-01"}]}, {"items": [rule(0)]}, {"items": [rule(34)]},
    {"items": [rule(17, color="blue")]}, {"items": [rule("8")]}, {"items": [rule(True)]},
    {"items": [rule(8, "other")]}, {"items": [rule(8, color="green")]},
    {"items": [rule(8), rule(8, "like")]}, {"items": [rule(8)] * 2},
    {"items": [rule(1, color="blue"), rule(16, color="blue")]},
    {"items": [rule(n) for n in range(1, 8)]},
    {"items": [rule(n, "exclude") for n in range(1, 29)]},
    {"items": [rule(n, "exclude", "blue") for n in range(1, 17)]},
    {"base_version": True, "enabled": False}, {"base_version": -1, "enabled": False},
    {"base_version": 2**53 - 1, "items": []},
])
def test_requires_explicit_single_scope_and_feasible_unique_rules(change):
    with pytest.raises(ValidationError):
        PreferenceUpdate.model_validate({"base_version": 1} | change)


def test_soft_likes_allow_multiple_options_and_hard_rules_win():
    items = ([rule(n, "like" if n < 33 else "keep") for n in range(33, 0, -1)]
             + [rule(n, "like" if n < 16 else "keep", "blue") for n in range(16, 0, -1)])
    update = PreferenceUpdate(base_version=0, items=items)
    assert len(update.items) == 49 and update.items[0].num == 1 and update.items[-1].num == 16
    original = SuggestionInput.model_validate(DATA)
    merged, use = apply_preferences(original, 12, update.items, False)
    assert merged.draft.pick.reds == [1, 2, 3, 8, 16, 33]
    assert merged.draft.pick.blue == 16
    assert original.draft.pick.reds == [8, 16]
    assert merged.draft.locked == original.draft.locked
    assert len(use.applied) == 7 and len(use.skipped) == 42
    assert PreferenceUpdate(base_version=1, items=use.applied + use.skipped).items == update.items


def test_manual_exclusions_win_even_when_both_colors_have_only_one_solution():
    draft = DRAFT | {"excluded": dict(reds=list(range(7, 34)), blues=list(range(2, 17))), "pick": EMPTY}
    data = SuggestionInput.model_validate(DATA | {"draft": draft})
    items = [Preference(**rule(8)), Preference(**rule(1, "exclude")), Preference(**rule(1, "exclude", "blue"))]
    merged, use = apply_preferences(data, 4, items, False)
    assert merged == data
    assert not use.applied and len(use.skipped) == 3


@pytest.mark.parametrize(("locked", "preference"), [
    (PICK, rule(16, "exclude")),
    (dict(reds=[], blue=4), rule(3, "keep", "blue")),
    (dict(reds=[], blue=4), rule(4, "exclude", "blue")),
    (dict(reds=[1, 2, 3, 4, 5, 6], blue=None), rule(7)),
])
def test_lock_conflict_requires_confirmation_and_never_unlocks(locked, preference):
    draft = DRAFT | {"pick": locked, "locked": locked}
    data = SuggestionInput.model_validate(DATA | {"draft": draft, "action": "suggest"})
    pref = Preference(**preference)
    with pytest.raises(ApiError) as caught:
        apply_preferences(data, 2, [pref], False)
    assert caught.value.problem.code == "MEMORY_LOCK_CONFLICT"
    merged, use = apply_preferences(data, 2, [pref], True)
    assert merged == data and use.skipped == [pref]


async def test_ordinary_account_and_guest_builds_do_not_mount_preferences(trial):
    for auth, sheets in ((None, None), (trial.auth, trial.sheets)):
        app = create_app(sample_feed("before"), auth=auth, sheets=sheets, assistant=trial.runtime)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN + "/api/v1/") as http:
            error(await http.get(PREFS), 404, "NOT_FOUND")
            error(await http.put(PREFS, json={"enabled": True, "base_version": 0}), 404, "NOT_FOUND")


async def test_account_stage_session_and_csrf_gate_both_operations(trial):
    http = trial.http
    update = dict(base_version=0, enabled=True)
    for stage in ("off", "login", "import"):
        trial.gate.set_stage(stage)
        error(await http.get(PREFS), 503, "ACCOUNT_PAUSED")
        error(await http.put(PREFS, json=update), 503, "ACCOUNT_PAUSED")
    trial.gate.set_stage("write")
    error(await http.get(PREFS + "?user=other"), 422, "INVALID_QUERY")
    error(await http.put(PREFS, json=update, headers={"Origin": "https://other.example"}), 403, "SESSION_CHANGED")
    del http.headers["X-CSRF-Token"]
    error(await http.get(PREFS), 403, "SESSION_CHANGED")
    error(await http.put(PREFS, json=update), 403, "SESSION_CHANGED")
    trial.sheets._transaction.assert_not_called()


async def test_no_implicit_memory_in_guest_commands_or_temporary_analyze_and_unversioned_turns(trial):
    http = trial.http
    for change in [
        TEMP | {"memory_version": 1},
        NEW | {"suggestion": DATA | {"action": "analyze", "draft": None}, "memory_version": 1},
        NEW | {"confirm_locked": True}, NEW | {"memory_version": True}, NEW | {"memory_version": -1},
        NEW | {"memory_version": 1, "memory": {"applied": [rule(16)]}},
    ]:
        error(await send(http, change), 422, "INVALID_QUERY")
    with patch.object(ConversationStore, "append", return_value=CHAT), patch.object(PreferenceStore, "state") as state:
        assert body(await send(http))["memory"] is None
        assert body(await send(http, TEMP))["memory"] is None
        state.assert_not_called()
    trial.sheets._transaction.assert_not_called()


async def test_disabled_memory_never_queries_rules_and_failed_write_does_not_claim_success(trial):
    conn = Mock()
    conn.execute.return_value.fetchone.return_value = (False, 0)
    trial.sheets._transaction.return_value = nullcontext(conn)
    http = trial.http
    initial = body(await http.get(PREFS))
    assert initial["enabled"] is False and initial["items"] == [] and initial["version"] == 0
    error(await http.put(PREFS, json={"base_version": 0, "items": [rule(8)]}), 409, "MEMORY_DISABLED")
    error(await send(http, NEW | {"memory_version": 0}), 409, "MEMORY_DISABLED")
    assert all("shicai.preference" not in call.args[0] for call in conn.execute.call_args_list)
    trial.sheets._transaction.side_effect = SheetError("SHEET_UNAVAILABLE")
    error(await http.put(PREFS, json={"base_version": 0, "enabled": True}), 503, "PREFERENCE_UNAVAILABLE")
    assert body(await http.get(QUOTA))["remaining"] == 2


async def test_turn_keeps_original_rules_and_auditable_memory_without_leaking_to_the_adapter(trial):
    items = [rule(8), rule(16), rule(23, "like"), rule(7, "exclude", "blue")]
    draft = {"pick": EMPTY, "locked": EMPTY, "excluded": {"reds": [8], "blues": []}}
    payload = NEW | {"suggestion": DATA | {"action": "suggest", "draft": draft}, "memory_version": 5}
    snapshot = PreferenceState(request_id=CHAT.id, enabled=True, version=5, items=items)
    with patch.object(PreferenceStore, "state", return_value=snapshot), \
            patch.object(ConversationStore, "append", autospec=True, return_value=CHAT) as append:
        reply = body(await send(trial.http, payload))
    assert reply["memory"] == {"version": 5, "applied": items[1:], "skipped": items[:1]}
    supplied = trial.adapter.generate.await_args.args[0]
    assert supplied.required_reds == (16, 23) and supplied.excluded_reds == (8,) and supplied.excluded_blues == (7,)
    assert not hasattr(supplied, "memory") and not hasattr(supplied, "user_id")
    _, request, result, _ = append.call_args.args
    assert request.suggestion.draft.model_dump() == draft
    turn = ConversationTurn(version=1, label="另选一组", suggestion=request.suggestion, result=result,
                            memory=append.call_args.kwargs["memory"])
    user_row = (1, "user", turn.label, result.issue, None)
    reply_row = (2, "assistant", result.explanation, result.issue, turn.model_dump_json())
    assert read_turn(user_row, reply_row, 1) == turn
    turn.memory = MemoryUse(version=5, applied=items, skipped=[])
    with pytest.raises(ApiError):
        read_turn(user_row, (*reply_row[:4], turn.model_dump_json()), 1)
