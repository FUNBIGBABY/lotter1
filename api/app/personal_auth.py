"""Single-profile session issuance for the dedicated loopback application."""

import re
from uuid import UUID

from fastapi import Request, Response

from .auth import AuthService, SessionStatus, masked
from .auth_store import AuthError, AuthStore, Identity

PERSONAL_HEADER = "X-Shicai-Personal"


def _no_mail(_email: str, _code: str) -> None:
    raise AuthError("AUTH_UNAVAILABLE")


class PersonalAuthService(AuthService):
    email_login = False

    def __init__(self, store: AuthStore, origin: str, secret: bytes, *, owner_id: UUID, live: bool = False):
        if not re.fullmatch(r"http://127\.0\.0\.1:[1-9][0-9]{0,4}", origin):
            raise ValueError("个人服务仅支持指定端口的本机回环地址")
        super().__init__(store=store, origin=origin, secret=secret, deliver=_no_mail)
        self.owner = Identity(owner_id, "personal@example.invalid")
        self.live = live
        self.session_name = "shicai-personal-" + origin.rsplit(":", 1)[1]
        self.session_paths = ("/api/v1/session", "/api/v1/me")
        self.options["samesite"] = "strict"

    def _browser(self, request: Request, *, account: bool = False) -> str:
        if (not request.client or request.client.host != "127.0.0.1" or request.url.scheme != "http"
                or request.headers.getlist("origin") not in ([], [self.origin])
                or request.headers.getlist("sec-fetch-site") not in ([], ["same-origin"])):
            raise AuthError("SESSION_CHANGED")
        if request.state.account_stage != "write":
            raise AuthError("ACCOUNT_PAUSED")
        return super()._browser(request, account=account)

    def _check_user(self, request: Request, user: Identity) -> None:
        if user != self.owner:
            raise AuthError("SESSION_CHANGED")

    def session(self, request: Request, response: Response) -> SessionStatus:
        # No bootstrap on simple navigation, private reads or public draw requests.
        if request.headers.getlist(PERSONAL_HEADER) != ["1"]:
            raise AuthError("SESSION_CHANGED")
        user, token = self.inspect(request)
        response.headers[PERSONAL_HEADER] = "1"
        response.headers["X-Shicai-Storage"] = "live" if self.live else "persistent"
        if user:
            return SessionStatus(request_id=request.state.request_id, stage="write",
                                 email=masked(user.email), csrf=self._csrf("user", token))
        return self._set_session(request, response, self.store.personal_login(self.owner))
