"""AI06. Snapshot and signature compatibility without a database or model provider."""

import json
from datetime import datetime, timezone
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.assistant_models import PlanIdentity, SuggestionInput, SuggestionResult, prepare
from app.assistant_provider import _request
from app.assistant_references import ReplySigner
from app.conversation_models import ConversationInput
from app.conversation_store import ConversationStore
from app.deepseek_transport import EXACT_EDIT_PROMPT, _prepare, _validated
from app.plan_identity import TemporaryVersions, ordinary_plan
from app.service import ApiError
from tests.test_assistant_analysis import ADVANCED, history
from tests.test_assistant_batches import ALT, QUESTION
from tests.test_assistant_followups import CHANGED, RED, follow
from tests.test_assistant_questions import ASK, PICK

THREAD = uuid4()
USER = uuid4()
SCOPE = f"ordinary:{THREAD}"
LABEL = "自然语言提问"
SUBJECT = bytes(32)


def result(candidate=PICK, candidates=None):
    return SuggestionResult(
        request_id=uuid4(), source="snapshot", generation=1, issue=ASK["issue"],
        from_issue=ASK["from_issue"], to_issue=ASK["to_issue"], draft_version=3, action="ask",
        simulated=False, statistics=prepare(history(), SuggestionInput.model_validate(ASK)).frequencies(),
        candidate=candidate, candidates=candidates, explanation="已核算本次样本。",
    )


def database(live=True):
    sheets = MagicMock()
    conn = sheets._transaction.return_value.__enter__.return_value
    return ConversationStore(sheets, USER, live_personal=live), conn


def header(version):
    return THREAD, "第1期", version, datetime.now(timezone.utc)


def test_selected_version_edit_uses_only_the_confirmed_replacement_and_checks_actual_response():
    signer = ReplySigner()
    card = result()
    card.plan = ordinary_plan(card, THREAD, 1)
    signer.attach(card, SCOPE, SUBJECT, 1)
    data = follow(ADVANCED, card.reference.model_dump(mode="json"), message="把蓝球换成11",
                  agent_mode="smart", edit=dict(color="blue", remove=PICK["blue"], replace_with=11))
    data["draft"] = dict(pick=dict(reds=[], blue=None), locked=dict(reds=[], blue=None),
                         excluded=dict(reds=[], blues=[]))
    ctx = prepare(history(), SuggestionInput.model_validate(data))
    checked, wire = _prepare(_request(ctx), 2048, agent_mode="smart")
    system, user = json.loads(wire)["messages"]
    assert system["content"] == EXACT_EDIT_PROMPT
    assert str(card.plan.set_id) not in str(wire)
    assert json.loads(user["content"])["required_blue"] == 11

    def output(blue):
        msg = json.dumps(dict(answer="参考搭配", candidate=dict(PICK, blue=blue)))
        return _validated(checked, dict(choices=[dict(finish_reason="stop", message=dict(role="assistant", content=msg))]))

    assert output(11) and not output(PICK["blue"]) and not output(12)


def append(card, suggestion=ADVANCED, version=1, latest=None, live=True):
    store, conn = database(live)
    data = ConversationInput.model_validate(dict(
        mode="ordinary", conversation_id=THREAD if version > 1 else None, base_version=version - 1,
        suggestion=suggestion,
    ))
    rows = [header(version)]
    if data.suggestion.edit:
        rows.append((latest.model_dump_json(),) if latest else None)
    conn.execute.return_value.fetchone.side_effect = [*rows, (1, True)]
    store.append(data, card, lambda: None)
    if data.suggestion.edit:
        query = conn.execute.call_args_list[1].args
        assert query[1] == (USER, THREAD, str(data.suggestion.reference.plan.set_id))
    raw = conn.execute.call_args.args[1][-1]
    assert suggestion["message"] not in raw and "reference" not in raw and "consent" not in raw
    assert "token" not in raw and "edit" not in raw
    return raw


def first_turn(card, raw, *, live=True, last=1):
    store, conn = database(live)
    mark = card.issue
    rows = [(1, "user", LABEL, mark, None), (2, "assistant", card.explanation, mark, raw)]
    conn.execute.return_value.fetchone.return_value = header(last)
    conn.execute.return_value.fetchall.return_value = rows
    return store.detail(THREAD, before=2 if last > 1 else None)["turns"][0].result


@pytest.mark.parametrize("batch", [False, True])
def test_stable_ids_across_pages_and_pre_upgrade_snapshots(batch):
    card = result(None, [PICK, ALT]) if batch else result()
    raw = append(card, QUESTION if batch else ADVANCED)
    assert card.plan.revision == 1 and card.plan.parent_revision is None
    ids = card.plan.ticket_ids
    assert len(set(ids)) == (2 if batch else 1) and card.plan.set_id not in ids
    assert card.plan == first_turn(card, raw).plan
    legacy = json.loads(raw)
    del legacy["result"]["plan"]
    old = json.dumps(legacy)
    assert first_turn(card, old, last=42).plan == card.plan
    assert first_turn(card, old, live=False).plan is None
    assert ordinary_plan(card, uuid4(), 1) != card.plan
    assert ordinary_plan(card, THREAD, 2) != card.plan
    after_restore = card.model_copy(update={"request_id": uuid4()})
    assert ordinary_plan(after_restore, THREAD, 1) != card.plan
    signer = ReplySigner()
    signer.attach(card, SCOPE, SUBJECT, 1)
    if batch:
        assert card.reference is None
    else:
        assert card.reference.plan == card.plan


def test_branches_are_numbered_after_latest_while_preserving_old_ticket_and_parent():
    signer = ReplySigner()
    root = result()
    archive = append(root)
    signer.attach(root, SCOPE, SUBJECT, 1)
    change = follow(ADVANCED, root.reference, edit=RED)
    child, branch = result(CHANGED), result(CHANGED)
    append(child, change, version=3)  # the root may predate persisted IDs
    append(branch, change, version=6, latest=child.plan)
    assert child.plan.revision == 2 and branch.plan.revision == 3
    assert child.plan.parent_revision == branch.plan.parent_revision == 1
    assert child.plan.set_id == branch.plan.set_id == root.plan.set_id
    assert child.plan.ticket_ids == branch.plan.ticket_ids == root.plan.ticket_ids
    assert first_turn(root, archive, last=6).candidate == root.candidate
    assert root.plan.revision == 1
    # Asking again with a quoted answer does not edit it.
    fresh = result()
    append(fresh, follow(ADVANCED, root.reference), version=7)
    assert fresh.plan.revision == 1 and fresh.plan.set_id != root.plan.set_id


@pytest.mark.parametrize("field", ["set_id", "ticket_ids", "revision", "parent_revision", "omit"])
def test_signature_includes_ids_and_parent_but_deepseek_body_never_does(field):
    signer = ReplySigner()
    card = result()
    card.plan = PlanIdentity(set_id=uuid4(), ticket_ids=[uuid4()], revision=4, parent_revision=1)
    signer.attach(card, SCOPE, SUBJECT, 1)
    ref = card.reference.model_dump(mode="json")
    request = SuggestionInput.model_validate(follow(ADVANCED, ref))
    signer.verify(request, SCOPE, SUBJECT, 1)
    payload = json.loads(_request(prepare(history(), request)))
    assert payload["previous"] == {"answer": card.explanation, "candidate": PICK}
    for secret in (str(card.plan.set_id), str(card.plan.ticket_ids[0]), card.reference.token, SCOPE):
        assert secret not in str(payload)
    for scope, subject in (("temporary:test", SUBJECT), ("ordinary:another", SUBJECT), (SCOPE, b"other")):
        with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
            signer.verify(request, scope, subject, 1)
    if field == "omit":
        del ref["plan"]
    else:
        ref["plan"][field] = dict(set_id=str(uuid4()), ticket_ids=[str(uuid4())],
                                  revision=5, parent_revision=2)[field]
    with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
        signer.verify(SuggestionInput.model_validate(follow(ADVANCED, ref)), SCOPE, SUBJECT, 1)


@pytest.mark.parametrize("reply", ["text", "old"])
def test_no_empty_field_on_text_or_legacy_result_and_signature(reply):
    card = result(None if reply == "text" else PICK)
    raw = append(card, live=reply == "text")
    assert "plan" not in json.loads(raw)["result"] and card.plan is None
    signer = ReplySigner()
    signer.attach(card, SCOPE, SUBJECT, 1)
    assert "plan" not in card.model_dump() and "plan" not in card.reference.model_dump()
    signer.verify(SuggestionInput.model_validate(follow(ADVANCED, card.reference)), SCOPE, SUBJECT, 1)


@pytest.mark.parametrize("revision,parent", [(1, 1), (0, None), (True, None), (3, None), (2, 2), (2, 3)])
def test_invalid_lineage(revision, parent):
    with pytest.raises(ValidationError):
        PlanIdentity(set_id=uuid4(), ticket_ids=[uuid4()], revision=revision, parent_revision=parent)


def test_identity_cannot_be_assigned_to_the_wrong_number_of_tickets():
    card = result()
    base = ordinary_plan(card, THREAD, 1).model_dump()
    for ids in [[], [base["set_id"]], base["ticket_ids"] * 2, [uuid4(), uuid4()]]:
        with pytest.raises(ValidationError):
            SuggestionResult.model_validate(card.model_dump() | {"plan": base | {"ticket_ids": ids}})
    with pytest.raises(ValidationError):
        SuggestionResult.model_validate(result(None).model_dump() | {"plan": base})
    with pytest.raises(ValidationError):
        SuggestionInput.model_validate(ADVANCED | {"plan": base})


def test_impossible_branch_in_first_turn_is_not_signed():
    card = result()
    raw = json.loads(append(card))
    raw["result"]["plan"].update(revision=2, parent_revision=1)
    with pytest.raises(ApiError, match="CONVERSATION_UNAVAILABLE"):
        first_turn(card, json.dumps(raw))


def test_temporary_branch_counter_holds_no_ticket_or_transcript_and_is_bounded():
    versions = TemporaryVersions()
    root, second, third = result(), result(CHANGED), result(CHANGED)
    versions.assign(root, None, editable=True)
    versions.check(root.plan)
    versions.assign(second, root.plan, editable=True)
    versions.assign(third, root.plan, editable=True)
    assert second.plan.revision == 2 and third.plan.revision == 3
    assert third.plan.parent_revision == 1 and third.plan.ticket_ids == root.plan.ticket_ids
    assert versions._latest == {root.plan.set_id: 3}
    restricted = result()
    versions.assign(restricted, None, editable=False)
    with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
        versions.check(restricted.plan)
    for _ in range(512):
        versions.assign(restricted, None, editable=True)
    assert len(versions._latest) == 512
    with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
        versions.check(root.plan)
    with pytest.raises(ApiError, match="REFERENCE_UNAVAILABLE"):
        versions.assign(result(), root.plan, editable=True)
