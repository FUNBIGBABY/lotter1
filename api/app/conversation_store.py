"""Account-scoped ordinary history. No database lease spans suggestion generation."""

from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass
from uuid import UUID, uuid4

from .assistant_models import PlanIdentity, SuggestionResult, check_output
from .assistant_text import validate_answer
from .conversation_models import BatchRevision, BatchRevisionReply, ConversationInput, ConversationSummary, ConversationTurn
from .plan_identity import ordinary_plan, revision
from .preference_models import MemoryUse, apply_preferences
from .preferences import check_memory
from .service import ApiError
from .sheet_store import SheetError, SheetStore

PAGE = 20
LABELS = {"complete": "保留已选并补齐", "suggest": "另选一组", "analyze": "分析当前走势", "ask": "自然语言提问"}
REQUEST_ONLY = {"provider_consent", "question_consent", "analysis_consent", "context_id",
                "reference", "reference_consent", "edit", "agent_mode", "tool_task", "history_query", "solve_spec",
                "expected_output"}


def unavailable() -> ApiError:
    return ApiError(503, "CONVERSATION_UNAVAILABLE", "会话记录暂不可用，请刷新会话列表后再试", True)


def summary(row) -> ConversationSummary:
    if row is None:
        raise ApiError(404, "CONVERSATION_NOT_FOUND", "找不到这段会话，请刷新会话列表")
    return ConversationSummary(id=row[0], title=row[1], version=row[2], updated_at=row[3])


def require_version(row, version: int) -> ConversationSummary:
    item = summary(row)
    if item.version != version:
        raise ApiError(409, "VERSION_CONFLICT", "会话已更新，请重新打开后再操作")
    return item


def _verify_cards(turn: ConversationTurn) -> None:
    data, result = turn.suggestion, turn.result
    if result.solve_result:
        from .solve_engine import verify_archived_solution
        verify_archived_solution(data, result)
    if result.plan and result.plan.revision > 1:
        if (result.plan.revision > turn.version or result.tool_result or turn.memory
                or (result.candidate and (data.action != "ask" or result.solve_result))
                or (result.candidates and result.solve_result and result.solve_result.requests)):
            raise unavailable()
    if data.count is not None:
        if (result.source != "snapshot" or result.candidate or result.reference
                or not result.candidates or len(result.candidates) != data.count):
            raise unavailable()
    elif result.candidates is not None or (
            data.action != "ask" and (data.action == "analyze") != (result.candidate is None)):
        raise unavailable()
    if data.action == "ask":
        if turn.memory or result.simulated or not result.statistics.sample_size:
            raise unavailable()
        validate_answer(result.explanation, result.statistics, agent=result.source == "snapshot")
    if turn.memory:
        # Replay the frozen decision without consulting today's memory table.
        snapshot = turn.memory
        data, usage = apply_preferences(data, snapshot.version, snapshot.applied + snapshot.skipped, True)
        if usage != snapshot:
            raise unavailable()
    draft = data.draft
    for pick in result.candidates or ([result.candidate] if result.candidate else []):
        if (not draft or not set(draft.pick.reds).issubset(pick.reds)
                or draft.pick.blue not in (None, pick.blue)
                or set(draft.excluded.reds).intersection(pick.reds) or pick.blue in draft.excluded.blues):
            raise unavailable()


def read_turn(user_row, reply_row, version: int) -> ConversationTurn:
    # The stored pair is immutable. Never attach history to the current issue or relabel old cards.
    turn = ConversationTurn.model_validate_json(reply_row[4])
    data, result = turn.suggestion, turn.result
    if (turn.version != version or data.message or result.reference is not None
            or any(getattr(data, key) is not None for key in REQUEST_ONLY)
            or turn.label != LABELS[data.action]
            or user_row[:4] != (2 * version - 1, "user", turn.label, data.issue)
            or reply_row[:4] != (2 * version, "assistant", result.explanation, data.issue)
            or any(getattr(data, key) != getattr(result, key) for key in
                   ("action", "issue", "generation", "from_issue", "to_issue", "draft_version"))):
        raise unavailable()
    _verify_cards(turn)
    return turn


@dataclass(frozen=True)
class ConversationStore:
    store: SheetStore
    user: UUID
    live_personal: bool = False

    def subject(self) -> bytes:
        return self.store.payload_mac(b"account-assistant-ledger", [str(self.user)])

    @contextmanager
    def _transaction(self):
        try:
            with self.store._transaction(self.user) as conn:
                yield conn
        except (SheetError, ValueError):
            raise unavailable() from None

    def recent(self, offset: int) -> dict:
        with self._transaction() as conn:
            rows = conn.execute("""
                SELECT id, title, version, updated_at FROM shicai.conversation
                WHERE user_id=%s ORDER BY updated_at DESC, id LIMIT %s OFFSET %s
            """, (self.user, PAGE + 1, offset)).fetchall()
            return dict(items=[summary(row) for row in rows[:PAGE]],
                        next_offset=offset + PAGE if len(rows) > PAGE else None)

    def detail(self, id: UUID, before: int | None) -> dict:
        with self._transaction() as conn:
            # Keep header and both halves of each turn consistent with a concurrent append or delete.
            item = summary(conn.execute("""
                SELECT id, title, version, updated_at FROM shicai.conversation
                WHERE user_id=%s AND id=%s FOR SHARE
            """, (self.user, id)).fetchone())
            last = item.version if before is None else min(before - 1, item.version)
            first = max(1, last - PAGE + 1)
            rows = conn.execute("""
                SELECT ordinal, role, body, code, (cards->0)::text FROM shicai.message
                WHERE user_id=%s AND conversation_id=%s AND ordinal BETWEEN %s AND %s ORDER BY ordinal
            """, (self.user, id, 2 * first - 1, 2 * last)).fetchall()
            if len(rows) != 2 * (last - first + 1):
                raise unavailable()
            turns = [read_turn(rows[n], rows[n + 1], first + n // 2) for n in range(0, len(rows), 2)]
            if self.live_personal:
                for turn in turns:
                    if turn.result.source == "snapshot" and not turn.result.plan:
                        turn.result.plan = ordinary_plan(turn.result, item.id, turn.version)
            return dict(conversation=item, turns=turns, next_before=first if first > 1 else None)

    def check(self, id: UUID, version: int):
        with self._transaction() as conn:
            row = conn.execute("""
                SELECT id, title, version, updated_at FROM shicai.conversation WHERE user_id=%s AND id=%s
            """, (self.user, id)).fetchone()
            require_version(row, version)

    def remove(self, id: UUID, version: int):
        with self._transaction() as conn:
            row = conn.execute("""
                SELECT id, title, version, updated_at FROM shicai.conversation
                WHERE user_id=%s AND id=%s FOR UPDATE
            """, (self.user, id)).fetchone()
            require_version(row, version)
            conn.execute("DELETE FROM shicai.conversation WHERE user_id=%s AND id=%s", (self.user, id))

    def append(self, data: ConversationInput, result: SuggestionResult,
               guard: Callable[[], None], *, memory: MemoryUse | None = None) -> ConversationSummary:
        if data.mode != "ordinary":
            raise ValueError("临时对话不能写入历史")
        if data.memory_version != (memory.version if memory else None):
            raise ValueError("会话偏好版本不一致")
        check_output(data.suggestion.expected_output, result.candidate, result.candidates)
        snapshot = data.suggestion.model_copy(update={"message": "", **dict.fromkeys(REQUEST_ONLY)})
        turn = ConversationTurn(version=data.base_version + 1, label=LABELS[snapshot.action],
                                suggestion=snapshot, result=result, memory=memory)
        _verify_cards(turn)
        with self._transaction() as conn:
            if data.conversation_id is None:
                row = conn.execute("""
                    INSERT INTO shicai.conversation (user_id, id, title, updated_at)
                    VALUES (%s, %s, %s, clock_timestamp()) RETURNING id, title, version, updated_at
                """, (self.user, uuid4(), f"第 {result.issue} 期 · {turn.label}")).fetchone()
            else:
                row = conn.execute("""
                    UPDATE shicai.conversation SET version=version+1, updated_at=clock_timestamp()
                    WHERE user_id=%s AND id=%s RETURNING id, title, version, updated_at
                """, (self.user, data.conversation_id)).fetchone()
            item = require_version(row, turn.version)
            if self.live_personal:
                if data.suggestion.edit:
                    # The quoted ID and revision have already passed HMAC verification.
                    # Under the same row lock as the append, branch from the quoted
                    # parent while numbering after the most recent sibling.
                    parent = data.suggestion.reference.plan
                    if parent is None:
                        raise unavailable()
                    row = conn.execute("""
                        SELECT (cards->0->'result'->'plan')::text FROM shicai.message
                        WHERE user_id=%s AND conversation_id=%s AND role='assistant'
                          AND cards->0->'result'->'plan'->>'set_id'=%s
                        ORDER BY ordinal DESC LIMIT 1
                    """, (self.user, item.id, str(parent.set_id))).fetchone()
                    # A legacy root has no stored plan until its first edit.
                    latest = PlanIdentity.model_validate_json(row[0]) if row else None
                    if latest and latest.ticket_ids != parent.ticket_ids:
                        raise unavailable()
                    result.plan = revision(parent, latest.revision if latest else 1)
                else:
                    result.plan = ordinary_plan(result, item.id, item.version)
            self._insert(conn, item, turn, guard)
            return item

    def _load_plan(self, conn, item: ConversationSummary, version: int) -> ConversationTurn:
        rows = conn.execute("""
            SELECT ordinal, role, body, code, (cards->0)::text FROM shicai.message
            WHERE user_id=%s AND conversation_id=%s AND ordinal BETWEEN %s AND %s ORDER BY ordinal
        """, (self.user, item.id, 2 * version - 1, 2 * version)).fetchall()
        if len(rows) != 2:
            raise unavailable()
        turn = read_turn(*rows, version)
        if not turn.result.plan:
            turn.result.plan = ordinary_plan(turn.result, item.id, version)
        return turn

    def revise(self, change: BatchRevision, request_id: UUID, guard: Callable[[], None]) -> BatchRevisionReply:
        if not self.live_personal:
            raise unavailable()
        from .batch_revision import revise_turn

        with self._transaction() as conn:
            # Lock the header first. Replaying a confirmation or writing from
            # a second tab cannot advance an already changed base version.
            row = conn.execute("""
                UPDATE shicai.conversation SET version=version+1, updated_at=clock_timestamp()
                WHERE user_id=%s AND id=%s RETURNING id, title, version, updated_at
            """, (self.user, change.conversation_id)).fetchone()
            item = require_version(row, change.base_version + 1)
            source = self._load_plan(conn, item, change.source_version)
            restore = self._load_plan(conn, item, change.restore_version) if change.restore_version else None
            row = conn.execute("""
                SELECT (cards->0->'result'->'plan')::text FROM shicai.message
                WHERE user_id=%s AND conversation_id=%s AND role='assistant'
                  AND cards->0->'result'->'plan'->>'set_id'=%s
                ORDER BY ordinal DESC LIMIT 1
            """, (self.user, item.id, str(change.source_plan.set_id))).fetchone()
            latest = PlanIdentity.model_validate_json(row[0]) if row else source.result.plan
            turn = revise_turn(change, source, latest, restore, request_id)
            _verify_cards(turn)
            self._insert(conn, item, turn, guard)
            return BatchRevisionReply(request_id=request_id, conversation=item, turn=turn)

    def _insert(self, conn, item: ConversationSummary, turn: ConversationTurn, guard: Callable[[], None]):
        result, memory = turn.result, turn.memory
        # A schedule may close during a row-lock wait. Resolve the issue and recheck the
        # publication after the lock, using the same application role as sheet confirmations.
        conn.execute("SELECT code FROM shicai.lock_issue(%s)", (result.issue,))
        if memory is not None:
            check_memory(conn, self.user, memory.version)
        guard()
        current = conn.execute("""
            SELECT p.revision, shicai.can_confirm(i, clock_timestamp())
            FROM shicai.issue i CROSS JOIN shicai.publication p WHERE i.code=%s
        """, (result.issue,)).fetchone()
        if not current or not current[1]:
            raise ApiError(409, "STALE_ISSUE", "可选期次已变化，请核实当前期次", True)
        if current[0] != result.generation:
            raise ApiError(409, "STALE_GENERATION", "开奖数据已更新，请重新读取期次", True)
        conn.execute("""
            INSERT INTO shicai.message(user_id, conversation_id, ordinal, role, body, code, created_at, cards)
            VALUES (%s, %s, %s, 'user', %s, %s, %s, '[]'),
                   (%s, %s, %s, 'assistant', %s, %s, %s, jsonb_build_array(%s::jsonb))
        """, (self.user, item.id, 2 * item.version - 1, turn.label, result.issue, item.updated_at,
              self.user, item.id, 2 * item.version, result.explanation, result.issue, item.updated_at,
              turn.model_dump_json(exclude={"suggestion": REQUEST_ONLY, "result": {"reference"}})))
