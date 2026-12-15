"""Single-user loopback site. Only the dedicated local launcher constructs it."""

from pathlib import Path
from uuid import UUID

from starlette.requests import Request
from starlette.responses import Response
from starlette.staticfiles import StaticFiles

from .account_rollout import AccountRollout
from .draw_status import add_draw_status
from .assistant_pg import PostgresLedger
from .assistant_quota import Policy, QuotaService
from .assistant_runtime import AssistantRuntime
from .auth_store import AuthStore
from .main import create_app
from .personal_auth import PersonalAuthService
from .sheet_store import SheetStore
from .source import Feed


def local_request(request: Request, origin: str) -> bool:
    # Avoid enabling the single local profile on a forwarded or cross-origin
    # request. In particular, do not trust forwarding headers for client/host.
    headers = request.headers
    # Allow following a link to the static landing page from another site.
    # X-Shicai-Personal and authenticated API calls still require same origin.
    landing = (request.method == "GET" and request.url.path == "/"
               and headers.getlist("sec-fetch-mode") == ["navigate"]
               and headers.getlist("sec-fetch-dest") == ["document"])
    return bool(request.client and request.client.host == "127.0.0.1"
                and request.url.scheme == "http"
                and headers.getlist("host") == [origin.removeprefix("http://")]
                and headers.getlist("origin") in ([], [origin])
                and (landing or headers.getlist("sec-fetch-site") in ([], ["none"], ["same-origin"]))
                and (request.method in ("GET", "HEAD") or headers.getlist("origin") == [origin]))


def personal_app(*, origin: str, feed: Feed, auth_store: AuthStore, sheets: SheetStore,
                 assistant: AssistantRuntime, public: Path, owner_id: UUID, csrf_secret: bytes, updates=None):
    live = updates is not None
    if feed.source != ("snapshot" if live else "sample"):
        raise ValueError("期次来源与个人资料不匹配")
    auth = PersonalAuthService(store=auth_store, origin=origin, secret=csrf_secret, owner_id=owner_id, live=live)
    policy = Policy(None, None, reserve_units=1 if assistant.deepseek_budget is not None else 2)
    quota = QuotaService(PostgresLedger(sheets.pool), policy)
    api = create_app(feed, auth=auth, sheets=sheets, rollout=AccountRollout("write"),
                     assistant=assistant, quota=quota, conversations=True)
    if live:
        add_draw_status(api, updates.status)

    @api.middleware("http")
    async def local_only(request: Request, call_next):
        if not local_request(request, origin):
            return Response(status_code=403, headers={"Cache-Control": "no-store"})
        if live and request.url.path.rstrip("/") == "/api/v1/me/imports":
            return Response(status_code=403, headers={"Cache-Control": "no-store"})
        request.state.live_personal = live
        response = await call_next(request)
        response.headers["Content-Security-Policy"] = "frame-ancestors 'none'; connect-src 'self'; base-uri 'none'"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    api.mount("/", StaticFiles(directory=public, html=True, follow_symlink=False))
    return api
