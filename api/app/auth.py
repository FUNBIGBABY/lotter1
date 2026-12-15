"""Opt-in, same-origin email login. Delivery is injected by the application."""

import hmac
import re
import secrets
from collections.abc import Callable
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, FastAPI, Header, Request, Response
from fastapi.responses import JSONResponse
from pydantic import Field

from .account_rollout import TRIAL_EMAILS, AccountRoute, Stage
from .auth_store import CODE_TTL, RESEND_SECONDS, SESSION_TTL, AuthError, AuthStore, Grant, Identity
from .models import Model

TOKEN = r"^[A-Za-z0-9_-]{43}$"
CSRF = r"^[0-9a-f]{64}$"
CsrfHeader = Annotated[str, Header(alias="X-CSRF-Token", description="当前浏览器 GET /session 返回的 csrf")]
ERRORS = {
    "ACCOUNT_PAUSED": (503, "当前账号功能暂未开放，本机记录仍可使用。"),
    "TRIAL_ONLY": (403, "仅可使用本机试用名单中的邮箱。"),
    "INVALID_EMAIL": (422, "请检查邮箱地址。"),
    "INVALID_QUERY": (422, "请检查输入后重试。"),
    "SESSION_CHANGED": (403, "登录状态已变化，请重新确认。"),
    "CODE_INVALID": (400, "验证码有误，请检查后重试。"),
    "CODE_EXPIRED": (400, "验证码已过期，请重新获取。"),
    "CODE_USED": (400, "验证码已使用或已被替换，请使用最新的验证码。"),
    "REGISTRATION_EXPIRED": (400, "建号凭证已失效，请重新验证邮箱。"),
    "RATE_LIMITED": (429, "尝试次数过多，请稍后再试。"),
    "DELIVERY_FAILED": (503, "验证码发送失败，请稍后重试。"),
    "AUTH_UNAVAILABLE": (503, "账号服务暂不可用，请稍后重试。"),
}


class EmailInput(Model):
    email: str = Field(max_length=320)


class VerifyInput(Model):
    challenge_id: str = Field(pattern=r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
    code: str = Field(pattern=r"^[0-9]{6}$")


class RegisterInput(Model):
    registration_token: str = Field(pattern=TOKEN)


class CodeSent(Model):
    request_id: UUID
    challenge_id: UUID
    expires_in: int
    resend_in: int


class RegistrationRequired(Model):
    request_id: UUID
    registration_token: str = Field(pattern=TOKEN)


class SessionStatus(Model):
    request_id: UUID
    stage: Stage
    email: str | None
    csrf: str = Field(pattern=CSRF)


class AuthProblem(Model):
    code: str
    message: str
    retryable: bool
    retry_after: int | None = None


class AuthFailure(Model):
    request_id: UUID
    error: AuthProblem


def normalize_email(value: str) -> str:
    """Support ordinary dot-atom mailboxes. Never merge aliases or fold the local part."""
    local, _, domain = value.strip().rpartition("@")
    try:
        domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError:
        raise AuthError("INVALID_EMAIL") from None
    labels = domain.split(".")
    if (not 1 <= len(local) <= 64 or len(local) + len(domain) + 1 > 254
            or not re.fullmatch(r"[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+", local)
            or local.startswith(".") or local.endswith(".") or ".." in local
            or len(labels) < 2 or labels[-1].isdigit()
            or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", s) for s in labels)):
        raise AuthError("INVALID_EMAIL")
    return local + "@" + domain


def masked(email: str) -> str:
    return email[:1] + "***@" + email.rsplit("@", 1)[1]


def check_trial(request: Request, email: str) -> None:
    if request.app.state.account_rollout is not None and email not in TRIAL_EMAILS:
        raise AuthError("TRIAL_ONLY")


def check_csrf(request: Request, csrf: str | None, *expected: str) -> None:
    if (not csrf or not re.fullmatch(CSRF, csrf)
            or request.headers.getlist("x-csrf-token") != [csrf]
            or not any(hmac.compare_digest(value, csrf) for value in expected)):
        raise AuthError("SESSION_CHANGED")


class AuthService:
    email_login = True

    def __init__(self, *, store: AuthStore, deliver: Callable[[str, str], None],
                 secret: bytes, origin: str):
        parsed = urlsplit(origin)
        trial = parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port
        if (len(secret) < 32 or not parsed.hostname or parsed.username is not None
                or origin != f"{parsed.scheme}://{parsed.netloc}" or (not trial and parsed.scheme != "https")):
            raise ValueError("账号服务需要指定可信同源地址和独立密钥")
        self.store, self.deliver = store, deliver
        self.origin, self.host, self._secret = origin, parsed.netloc, secret
        self.legacy_prefix = f"shicai-trial-{parsed.port}-" if trial else None
        prefix = f"shicai-trial-v2-{parsed.port}-" if trial else "__Host-shicai-"
        self.session_name, self.guest_name = prefix + "session", prefix + "guest"
        self.options = dict(secure=not trial, httponly=True, samesite="lax")
        # Some local WebKit builds send cookies even on credentials: omit.
        # Exclude public draws and replay by path. HTTPS __Host- requires /.
        self.guest_paths = ("/api/v1/session", "/api/v1/auth") if trial else ("/",)
        self.session_paths = (*self.guest_paths, "/api/v1/me") if trial else ("/",)

    def retire_legacy_cookies(self, request: Request, response: Response) -> None:
        if self.legacy_prefix:
            for suffix in ("guest", "session"):
                name = self.legacy_prefix + suffix
                if name in request.cookies:
                    response.delete_cookie(name, path="/api/v1", **self.options)

    def _csrf(self, scope: str, token: str) -> str:
        return hmac.digest(self._secret, f"csrf:{scope}:{token}".encode(), "sha256").hex()

    def _check_user(self, request: Request, user: Identity) -> None:
        check_trial(request, user.email)

    def _browser(self, request: Request, *, account: bool = False) -> str:
        if request.app.state.account_rollout is not None:
            # Check again on the worker, after body parsing and any queue wait.
            request.app.state.account_rollout.check()
        if request.query_params and not account:
            raise AuthError("INVALID_QUERY")
        if (request.headers.getlist("host") != [self.host]
                or request.method != "GET" and request.headers.getlist("origin") != [self.origin]):
            raise AuthError("SESSION_CHANGED")
        token = request.cookies.get(self.session_name, "")
        return token if re.fullmatch(TOKEN, token) else ""

    def inspect(self, request: Request, csrf: str | None = None, *, account: bool = False):
        token = self._browser(request, account=account)
        user = self.store.session(token) if token else None
        if token and request.app.state.account_rollout is not None:
            # A stage change can start while waiting on the identity store.
            # Don't start a second transaction with the old permissions.
            request.app.state.account_rollout.check()
        # Private reads must bind to the same session as the tab. A different
        # tab may have changed the cookie even if the masked emails match.
        if account and not user:
            raise AuthError("SESSION_CHANGED")
        if user and (account or request.method != "DELETE"):
            self._check_user(request, user)
        if account or request.method != "GET":
            guest = request.cookies.get(self.guest_name, "")
            if not user and not re.fullmatch(TOKEN, guest):
                raise AuthError("SESSION_CHANGED")
            check_csrf(request, csrf, self._csrf("user", token) if user else self._csrf("guest", guest))
            if user and not account and request.method != "DELETE":
                raise AlreadyLoggedIn()
        return user, token

    def paused(self, request: Request, response: Response) -> SessionStatus:
        # No store lookup or account identity while paused. A different
        # CSRF scope permits logout only and stays bound to this cookie.
        token = self._browser(request)
        if not token:
            return self.guest(request, response)
        return SessionStatus(request_id=request.state.request_id, stage="off", email=None,
                             csrf=self._csrf("logout", token))

    def revoke(self, request: Request, csrf: str) -> None:
        if request.state.account_stage == "off" and (token := self._browser(request)):
            check_csrf(request, csrf, self._csrf("logout", token), self._csrf("user", token))
            self.store.logout(token)
        else:
            user, token = self.inspect(request, csrf)
            if user:
                self.store.logout(token)

    def guest(self, request: Request, response: Response, *, rotate=False) -> SessionStatus:
        nonce = request.cookies.get(self.guest_name, "")
        if rotate or not re.fullmatch(TOKEN, nonce):
            nonce = secrets.token_urlsafe(32)
            for path in self.guest_paths:
                response.set_cookie(self.guest_name, nonce, path=path, **self.options)
        return SessionStatus(request_id=request.state.request_id, stage=request.state.account_stage,
                             email=None, csrf=self._csrf("guest", nonce))

    def login(self, request: Request, response: Response, grant: Grant) -> SessionStatus:
        check_trial(request, grant.email)
        return self._set_session(request, response, grant)

    def _set_session(self, request: Request, response: Response, grant: Grant) -> SessionStatus:
        if not grant.token or not re.fullmatch(TOKEN, grant.token):
            raise AuthError("AUTH_UNAVAILABLE")
        for path in self.session_paths:
            response.set_cookie(self.session_name, grant.token, path=path, max_age=SESSION_TTL, **self.options)
        return SessionStatus(request_id=request.state.request_id, stage=request.state.account_stage,
                             email=masked(grant.email),
                             csrf=self._csrf("user", grant.token))

    def session(self, request: Request, response: Response) -> SessionStatus:
        self.retire_legacy_cookies(request, response)
        if request.state.account_stage == "off":
            return self.paused(request, response)
        user, token = self.inspect(request)
        if not user:
            return self.guest(request, response)
        return SessionStatus(request_id=request.state.request_id, stage=request.state.account_stage,
                             email=masked(user.email), csrf=self._csrf("user", token))


class AlreadyLoggedIn(AuthError):
    def __init__(self):
        super().__init__("SESSION_CHANGED")


def auth_failure(request: Request, exc: AuthError) -> JSONResponse:
    code = exc.code if exc.code in ERRORS else "AUTH_UNAVAILABLE"
    request.state.report_reason = code
    status, message = ERRORS[code]
    if isinstance(exc, AlreadyLoggedIn):
        status = 409
    error = AuthProblem(code=code, message=message, retryable=status in (429, 503) or code == "CODE_INVALID",
                        retry_after=exc.retry_after)
    body = AuthFailure(request_id=request.state.request_id, error=error)
    headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else {}
    return JSONResponse(body.model_dump(mode="json", exclude_none=True), status, headers)


def add_auth_routes(app: FastAPI, service: AuthService | None) -> None:
    # The contract generator mounts these routes without creating a store.
    def configured() -> AuthService:
        if service is None:
            raise AuthError("AUTH_UNAVAILABLE")
        return service

    app.add_exception_handler(AuthError, auth_failure)
    router = APIRouter(prefix="/api/v1", route_class=AccountRoute, responses={
        status: {"model": AuthFailure} for status in (400, 403, 409, 422, 429, 503)
    })

    @router.get("/session", operation_id="getSession", summary="核实会话并取得本次操作凭据")
    def session(request: Request, response: Response) -> SessionStatus:
        return configured().session(request, response)

    # A dedicated local identity has no email login or logout endpoints.
    if service is not None and not service.email_login:
        app.include_router(router)
        return

    @router.post("/auth/code", operation_id="sendCode", summary="获取邮箱验证码")
    def send_code(body: EmailInput, request: Request, x_csrf_token: CsrfHeader) -> CodeSent:
        auth = configured()
        auth.inspect(request, x_csrf_token)
        email = normalize_email(body.email)
        check_trial(request, email)
        challenge, code = auth.store.issue(email)
        try:
            auth.deliver(email, code)
        except Exception:
            auth.store.cancel(challenge)
            raise AuthError("DELIVERY_FAILED", RESEND_SECONDS) from None
        return CodeSent(request_id=request.state.request_id, challenge_id=challenge,
                        expires_in=CODE_TTL, resend_in=RESEND_SECONDS)

    @router.post("/auth/verify", operation_id="verifyCode", summary="验证邮箱，首次使用须确认建号")
    def verify(body: VerifyInput, request: Request, response: Response,
               x_csrf_token: CsrfHeader) -> SessionStatus | RegistrationRequired:
        auth = configured()
        auth.inspect(request, x_csrf_token)
        grant = auth.store.verify(UUID(body.challenge_id), body.code)
        if grant.registration_token:
            check_trial(request, grant.email)
            return RegistrationRequired(request_id=request.state.request_id,
                                        registration_token=grant.registration_token)
        return auth.login(request, response, grant)

    @router.post("/auth/register", operation_id="registerAccount", summary="确认建号并登录")
    def register(body: RegisterInput, request: Request, response: Response,
                 x_csrf_token: CsrfHeader) -> SessionStatus:
        auth = configured()
        auth.inspect(request, x_csrf_token)
        return auth.login(request, response, auth.store.register(body.registration_token))

    @router.delete("/session", operation_id="logout", summary="撤销当前设备的会话")
    def logout(request: Request, response: Response, x_csrf_token: CsrfHeader) -> SessionStatus:
        auth = configured()
        auth.revoke(request, x_csrf_token)
        for path in auth.session_paths:
            response.delete_cookie(auth.session_name, path=path, **auth.options)
        return auth.guest(request, response, rotate=True)

    app.include_router(router)
