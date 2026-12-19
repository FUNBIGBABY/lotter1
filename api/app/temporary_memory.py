"""One disposable app instance, one bounded set of temporary read grants."""

from dataclasses import dataclass
from hashlib import sha256
from math import ceil
from threading import Lock
from time import monotonic
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Request
from pydantic import Field

from .auth import AuthError, AuthService, CsrfHeader
from .conversation_models import GrantId
from .models import Model
from .preference_models import PreferenceState
from .preferences import PreferenceStore, unavailable
from .service import ApiError
from .sheet_store import SheetStore
from .sheets import account

LIFETIME = 30 * 60
CAPACITY = 256


class StartTemporaryMemory(Model):
    """明确开启本次临时对话的只读授权，发送空对象。"""


class TemporaryGrant(Model):
    temporary_grant: GrantId


class TemporaryMemory(PreferenceState):
    enabled: Literal[True]
    temporary_grant: GrantId
    expires_in: int = Field(ge=1, le=LIFETIME, description="剩余有效秒数，查询和使用均不续期")


class TemporaryMemoryRevoked(Model):
    request_id: UUID
    revoked: Literal[True]


@dataclass(frozen=True, slots=True)
class _Grant:
    owner: bytes
    version: int
    expires: float


def owner_digest(user: UUID, csrf: str) -> bytes:
    # The authenticated CSRF value is derived from the current login cookie.
    return sha256(user.bytes + csrf.encode("ascii")).digest()


def invalid() -> ApiError:
    return ApiError(409, "MEMORY_GRANT_INVALID", "本次偏好授权已失效，请重新开启")


class TemporaryGrants:
    """Keep only an owner digest, version and fixed deadline. Never store preferences or chat."""

    def __init__(self):
        self._active: dict[UUID, _Grant] = {}
        self._lock = Lock()

    def issue(self, owner: bytes, version: int) -> UUID:
        with self._lock:
            now = monotonic()
            if len(self._active) >= CAPACITY:
                self._active = {k: g for k, g in self._active.items() if g.expires > now}
                if len(self._active) >= CAPACITY:
                    raise unavailable()
            key = uuid4()
            self._active[key] = _Grant(owner, version, now + LIFETIME)
            return key

    def require(self, key: UUID, owner: bytes, version: int | None = None) -> tuple[int, int]:
        with self._lock:
            grant = self._active.get(key)
            if not grant or grant.owner != owner or (version is not None and version != grant.version):
                raise invalid()
            remaining = ceil(grant.expires - monotonic())
            if remaining <= 0:
                del self._active[key]
                raise invalid()
            # Adding the lifetime and subtracting the same coarse clock tick
            # can round just above the limit. Never change the stored expiry.
            return grant.version, min(LIFETIME, remaining)

    def revoke(self, key: UUID, owner: bytes) -> None:
        with self._lock:
            grant = self._active.get(key)
            if grant and grant.owner != owner:
                raise invalid()
            self._active.pop(key, None)


def add_temporary_memory_routes(router: APIRouter, auth: AuthService | None, sheets: SheetStore | None,
                                grants: TemporaryGrants) -> None:
    @router.post("/temporary-memory", operation_id="readTemporaryMemory",
                 summary="明确开启或按原授权查询本次临时对话的只读偏好")
    def read(request: Request, body: StartTemporaryMemory | TemporaryGrant,
             x_csrf_token: CsrfHeader) -> TemporaryMemory:
        store, user = account(auth, sheets, request, x_csrf_token)
        owner = owner_digest(user, x_csrf_token)
        key = body.temporary_grant if isinstance(body, TemporaryGrant) else None
        expected = grants.require(key, owner)[0] if key else None

        def guard():
            if account(auth, sheets, request, x_csrf_token)[1] != user:
                raise AuthError("SESSION_CHANGED")
            if key:
                grants.require(key, owner)

        state = PreferenceStore(store, user).state(request.state.request_id, guard, expected=expected)
        if not state.enabled:
            raise ApiError(409, "MEMORY_DISABLED", "请先在普通对话中开启长期偏好记忆")
        token = key or grants.issue(owner, state.version)
        _, remaining = grants.require(token, owner, state.version)
        return TemporaryMemory(**state.model_dump(), temporary_grant=token, expires_in=remaining)

    @router.delete("/temporary-memory", operation_id="revokeTemporaryMemory",
                   summary="仅撤销本次临时对话的只读授权，不修改账号设置")
    def revoke(request: Request, body: TemporaryGrant, x_csrf_token: CsrfHeader) -> TemporaryMemoryRevoked:
        _, user = account(auth, sheets, request, x_csrf_token)
        grants.revoke(body.temporary_grant, owner_digest(user, x_csrf_token))
        return TemporaryMemoryRevoked(request_id=request.state.request_id, revoked=True)
