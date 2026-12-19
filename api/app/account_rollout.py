"""Process-local controls for the disposable account trial."""

from threading import Condition
from typing import Literal

from fastapi.routing import APIRoute

from .auth_store import AuthError

Stage = Literal["off", "login", "import", "write"]
TRIAL_EMAILS = frozenset(name + "@example.invalid" for name in ("alice", "anna", "bob", "cancel", "discard"))

# Use FastAPI's matched operation, never a raw URL or client-supplied flag.
SESSION = {"getSession", "logout"}
LOGIN = SESSION | {"sendCode", "verifyCode", "registerAccount"}
IMPORT = LOGIN | {"getSheet", "getHistory", "getChanges", "importGuest"}
WRITE = IMPORT | {"addPick", "editPick", "removePick", "deleteHistory", "putDraft", "putFavorite", "putAnalysis",
                  "listConversations", "getConversation", "deleteConversation", "getConversationQuota", "suggestTurn",
                  "getPreferences", "updatePreferences", "readTemporaryMemory", "revokeTemporaryMemory", "stopTurn",
                  "reviseBatch", "planConditions"}
OPERATIONS = {"off": SESSION, "login": LOGIN, "import": IMPORT, "write": WRITE}


class AccountRollout:
    """Use set_stage on the operator thread, separate from the ASGI loop."""

    def __init__(self, stage: Stage = "off"):
        self._condition = Condition()
        self._active = 0
        self._switching = False
        self._stage: Stage = "off"
        self.set_stage(stage)

    @property
    def stage(self) -> Stage:
        with self._condition:
            return self._stage

    def set_stage(self, stage: Stage) -> None:
        if not isinstance(stage, str) or stage not in OPERATIONS:
            raise ValueError("无效的账号试用阶段")
        with self._condition:
            self._condition.wait_for(lambda: not self._switching)
            if stage == self._stage:
                return
            self._switching = True
            try:
                self._condition.wait_for(lambda: not self._active)
                self._stage = stage
            finally:
                self._switching = False
                self._condition.notify_all()

    def enter(self, operation: str | None) -> Stage:
        with self._condition:
            if self._switching or operation not in OPERATIONS[self._stage]:
                raise AuthError("ACCOUNT_PAUSED")
            self._active += 1
            return self._stage

    def check(self) -> None:
        with self._condition:
            if self._switching:
                raise AuthError("ACCOUNT_PAUSED")

    def leave(self) -> None:
        with self._condition:
            self._active -= 1
            if not self._active:
                self._condition.notify_all()


class AccountRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def guarded(request):
            response = await handler(request)
            gate = request.app.state.account_rollout
            if gate is not None and self.operation_id != "logout":
                # A slow read may have started with broader permissions.
                # Drop its private body and cookies before sending headers.
                gate.check()
            return response

        return guarded

    async def handle(self, scope, receive, send):
        gate = scope["app"].state.account_rollout
        if gate is None:
            scope["state"]["account_stage"] = "write"
            return await super().handle(scope, receive, send)
        scope["state"]["account_stage"] = gate.enter(self.operation_id)
        try:
            # Drain in-flight transactions and responses before acknowledging
            # the stage change. Public draws and replay never enter this gate.
            await super().handle(scope, receive, send)
        finally:
            gate.leave()
