"""Short transactions for opt-in account memory. Authorized temporary chats have read-only access."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import APIRouter, FastAPI, Request

from .account_rollout import AccountRoute
from .auth import AuthError, AuthFailure, AuthService, CsrfHeader
from .preference_models import Preference, PreferenceState, PreferenceUpdate
from .service import ApiError
from .sheet_store import SheetError, SheetStore
from .sheets import account

if TYPE_CHECKING:
    from psycopg import Connection


def unavailable() -> ApiError:
    return ApiError(503, "PREFERENCE_UNAVAILABLE", "暂时无法核实偏好，请重新查询后再试", True)


def _check(enabled: bool, version: int, expected: int, *, require_enabled: bool = True) -> None:
    if require_enabled and not enabled:
        raise ApiError(409, "MEMORY_DISABLED", "记忆已关闭，请先确认记忆设置")
    if version != expected:
        raise ApiError(409, "MEMORY_VERSION_CONFLICT", "偏好已更新，请先重新查询")


def _settings(conn: Connection, user: UUID, *, writing: bool = False) -> tuple[bool, int]:
    lock = "FOR NO KEY UPDATE" if writing else "FOR SHARE"
    row = conn.execute("""
        SELECT memory_enabled, memory_version FROM shicai.app_user WHERE id=%s
    """ + lock, (user,)).fetchone()
    if not row:
        raise unavailable()
    return row


def check_memory(conn: Connection, user: UUID, version: int) -> None:
    # Reuse the conversation transaction and hold the lock through message commit.
    _check(*_settings(conn, user), version)


def _items(conn: Connection, user: UUID) -> list[Preference]:
    rows = conn.execute("SELECT color, num, choice FROM shicai.preference WHERE user_id=%s", (user,))
    return [Preference(color=color, num=num, choice=choice) for color, num, choice in rows]


def _replace(conn: Connection, user: UUID, items: list[Preference]) -> None:
    # The row lock on app_user serializes all edits for this account. Preserve
    # confirmation timestamps of unchanged entries and bound the batch to 49.
    original = {(p.color, p.num): p.choice for p in _items(conn, user)}
    updated = {(p.color, p.num): p.choice for p in items}
    remove = [(user, *key) for key in original.keys() - updated.keys()]
    change = [(user, *key, choice) for key, choice in updated.items() if original.get(key) != choice]
    with conn.cursor() as cursor:
        if remove:
            cursor.executemany("DELETE FROM shicai.preference WHERE user_id=%s AND color=%s AND num=%s", remove)
        if change:
            cursor.executemany("""
                INSERT INTO shicai.preference(user_id, color, num, choice, confirmed_at)
                VALUES (%s, %s, %s, %s, clock_timestamp())
                ON CONFLICT (user_id, color, num) DO UPDATE
                    SET choice=EXCLUDED.choice, confirmed_at=EXCLUDED.confirmed_at
            """, change)


@dataclass(frozen=True)
class PreferenceStore:
    store: SheetStore
    user: UUID

    def recheck(self, version: int, guard: Callable[[], None]) -> None:
        """Verify a temporary read again without fetching the numbers a second time."""
        try:
            with self.store._transaction(self.user) as conn:
                check_memory(conn, self.user, version)
                guard()
        except SheetError:
            raise unavailable() from None

    def state(self, request_id: UUID, guard: Callable[[], None], *, update: PreferenceUpdate | None = None,
              expected: int | None = None) -> PreferenceState:
        """Read, edit or take a versioned snapshot. An off switch never touches preference rows."""
        try:
            with self.store._transaction(self.user) as conn:
                enabled, version = _settings(conn, self.user, writing=update is not None)
                guard()
                if expected is not None:
                    _check(enabled, version, expected)
                if update is not None:
                    _check(enabled, version, update.base_version, require_enabled=update.items is not None)
                    if update.items is not None:
                        _replace(conn, self.user, update.items)
                    else:
                        enabled = update.enabled
                    row = conn.execute("""
                        UPDATE shicai.app_user SET memory_enabled=%s, memory_version=memory_version+1
                        WHERE id=%s AND memory_version=%s RETURNING memory_enabled, memory_version
                    """, (enabled, self.user, version)).fetchone()
                    if row != (enabled, version + 1):
                        raise unavailable()
                    version += 1
                state = PreferenceState(request_id=request_id, enabled=enabled, version=version,
                                        items=_items(conn, self.user) if enabled else [])
                if update is not None and update.items is not None and state.items != update.items:
                    raise unavailable()
                # A second device may have ended the session during a lock wait.
                guard()
                return state
        except (SheetError, ValueError):
            raise unavailable() from None


def add_preference_routes(api: FastAPI, auth: AuthService | None, sheets: SheetStore | None) -> None:
    router = APIRouter(prefix="/api/v1/me/preferences", route_class=AccountRoute, responses={
        code: {"model": AuthFailure} for code in (403, 409, 422, 500, 503)
    })

    def state(request: Request, csrf: str, update: PreferenceUpdate | None = None) -> PreferenceState:
        store, user = account(auth, sheets, request, csrf)

        def guard():
            if account(auth, sheets, request, csrf)[1] != user:
                raise AuthError("SESSION_CHANGED")

        return PreferenceStore(store, user).state(request.state.request_id, guard, update=update)

    @router.get("", operation_id="getPreferences", summary="查看账号记忆状态，仅开启后返回偏好")
    def get(request: Request, x_csrf_token: CsrfHeader) -> PreferenceState:
        return state(request, x_csrf_token)

    @router.put("", operation_id="updatePreferences", summary="按版本切换记忆或替换已确认的选号偏好")
    def update(request: Request, body: PreferenceUpdate, x_csrf_token: CsrfHeader) -> PreferenceState:
        return state(request, x_csrf_token, body)

    api.include_router(router)
