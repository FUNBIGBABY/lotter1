"""Account-scoped picks, issue history and explicit whole-issue erasure."""

from datetime import date
from typing import Annotated, Literal, Self
from uuid import UUID

from fastapi import APIRouter, FastAPI, Query, Request
from fastapi.responses import JSONResponse
from pydantic import AwareDatetime, Field, model_validator

from .account_rollout import AccountRoute
from .auth import AuthError, AuthFailure, AuthProblem, AuthService, CsrfHeader
from .models import Blue, Code, Model, Red, Revision
from .sheet_store import SheetError, SheetStore

Version = Annotated[int, Field(ge=0, le=2**53 - 1)]
ERRORS = {
    "ISSUE_CLOSED": (409, "该期已不能修改，请刷新期次。"),
    "ISSUE_OPEN": (409, "该期尚未截止，不能删除选号历史。"),
    "HISTORY_NOT_FOUND": (404, "未找到该期选号历史，请刷新记录。"),
    "INVALID_HISTORY": (422, "请检查要删除的期次和记录版本。"),
    "ANALYSIS_DELETED": (409, "该期分析已随选号历史删除，不能重新写入。"),
    "SCHEDULE_UNKNOWN": (409, "期次安排尚未核实，请刷新期次。"),
    "VERSION_CONFLICT": (409, "账号记录已更新，请重新核对后再保存。"),
    "DRAFT_CONFLICT": (409, "草稿已变化，请重新核对号码后再确认。"),
    "IMPORT_RECEIPT_UNAVAILABLE": (409, "原导入缺少逐项结果，请刷新账号并重新预览。"),
    "REQUEST_REUSED": (409, "该请求编号已用于其他操作，请重新核对号码单。"),
    "DUPLICATE_PICK": (409, "本期号码单中已有这注号码。"),
    "PICK_NOT_FOUND": (404, "找不到这注号码，请刷新号码单。"),
    "INVALID_PICK": (422, "请检查号码和请求参数。"),
    "INVALID_SYNC": (422, "请检查同步记录和请求参数。"),
    "SHEET_UNAVAILABLE": (503, "账号号码单暂不可用，请稍后重试。"),
}


class PickFields(Model):
    reds: list[Red] = Field(min_length=6, max_length=6)
    blue: Blue
    origin: Literal["manual", "mixed", "random"]

    @model_validator(mode="after")
    def check_order(self) -> Self:
        if self.reds != sorted(set(self.reds)):
            raise ValueError("红球应为严格升序且不重复")
        return self


class SheetMutation(Model):
    request_id: UUID = Field(strict=False, description="本次操作的唯一编号，重试时保持不变")
    base_version: Version


class PickInput(SheetMutation, PickFields):
    pass


class AddPickInput(PickInput):
    draft_version: Revision | None = Field(default=None, description="同时确认并清除指定版本的账号草稿")


class AccountPick(PickFields):
    id: UUID


class AccountSheet(Model):
    code: Code
    draw_date: date
    version: Version
    closed: bool
    picks: list[AccountPick]


class SheetResponse(AccountSheet):
    request_id: UUID


class SheetReceipt(Model):
    request_id: UUID
    sheet: AccountSheet
    accepted_at: AwareDatetime
    revision: Revision
    replayed: bool


class HistoryIssue(Model):
    code: Code
    draw_date: date
    count: int = Field(ge=1)


class SheetHistory(Model):
    request_id: UUID
    items: list[HistoryIssue]
    next_before: Code | None


class HistoryDeleteInput(SheetMutation):
    base_version: Revision = Field(description="确认框所示的号码单版本")
    delete_analysis: bool = Field(description="仅明确勾选时同时删除本期分析标记")
    analysis_version: Version = Field(description="本期分析的同步版本。从未保存过则传 0")


class HistoryDeleteResult(Model):
    request_id: UUID
    operation_id: UUID = Field(description="原始删除请求体的 request_id")
    code: Code
    revision: Revision
    replayed: bool
    delete_analysis: bool


def sheet_failure(request: Request, exc: SheetError) -> JSONResponse:
    code = exc.code if exc.code in ERRORS else "SHEET_UNAVAILABLE"
    status, message = ERRORS[code]
    error = AuthProblem(code=code, message=message, retryable=status == 503)
    body = AuthFailure(request_id=request.state.request_id, error=error)
    return JSONResponse(body.model_dump(mode="json", exclude_none=True), status)


def account(auth: AuthService | None, sheets: SheetStore | None, request: Request, csrf: str,
            *, allowed: tuple[str, ...] = ()) -> tuple[SheetStore, UUID]:
    if auth is None or sheets is None:
        raise SheetError("SHEET_UNAVAILABLE")
    query = request.query_params
    if any(key not in allowed for key in query) or len(query.multi_items()) != len(query):
        raise AuthError("INVALID_QUERY")
    user, _ = auth.inspect(request, csrf, account=True)
    return sheets, user.user_id


def add_sheet_routes(app: FastAPI, auth: AuthService | None, sheets: SheetStore | None) -> None:
    app.add_exception_handler(SheetError, sheet_failure)
    router = APIRouter(prefix="/api/v1/me", route_class=AccountRoute, responses={
        status: {"model": AuthFailure} for status in (403, 404, 409, 422, 500, 503)
    })

    @router.get("/issues/{issue}", operation_id="getSheet", summary="读取账号指定期次的号码单")
    def get_sheet(issue: Code, request: Request, x_csrf_token: CsrfHeader) -> SheetResponse:
        store, user_id = account(auth, sheets, request, x_csrf_token)
        return SheetResponse(request_id=request.state.request_id, **store.get(user_id, issue))

    @router.get("/history", operation_id="getHistory", summary="按期倒序读取有正式选注的已截止期次")
    def history(request: Request, x_csrf_token: CsrfHeader, before: Code | None = None,
                limit: Annotated[int, Query(ge=1, le=100)] = 20) -> SheetHistory:
        if request.query_params.get("limit", str(limit)) != str(limit):
            raise AuthError("INVALID_QUERY")
        store, user_id = account(auth, sheets, request, x_csrf_token, allowed=("before", "limit"))
        result = store.history(user_id, before=before, limit=limit)
        return SheetHistory(request_id=request.state.request_id, **result)

    @router.delete("/history/{issue}", operation_id="deleteHistory",
                   summary="删除本人已截止期的全部正式选注，按确认范围保留或删除该期分析")
    def delete_history(issue: Code, body: HistoryDeleteInput, request: Request,
                       x_csrf_token: CsrfHeader) -> HistoryDeleteResult:
        store, user_id = account(auth, sheets, request, x_csrf_token)
        result = store.delete_history(user_id, issue, **body.model_dump())
        return HistoryDeleteResult(request_id=request.state.request_id, **result)

    def write(request: Request, csrf: str, issue: str, action: str,
              body: SheetMutation, pick_id: UUID | None = None) -> SheetReceipt:
        store, user_id = account(auth, sheets, request, csrf)
        result = store.write(user_id, issue, action=action, pick_id=pick_id, **body.model_dump(exclude_none=True))
        return SheetReceipt(request_id=request.state.request_id, **result)

    @router.post("/issues/{issue}/picks", operation_id="addPick", summary="确认一注号码")
    def add(issue: Code, body: AddPickInput, request: Request, x_csrf_token: CsrfHeader) -> SheetReceipt:
        return write(request, x_csrf_token, issue, "add", body)

    @router.put("/issues/{issue}/picks/{pick_id}", operation_id="editPick", summary="截止前修改一注号码")
    def edit(issue: Code, pick_id: UUID, body: PickInput, request: Request,
             x_csrf_token: CsrfHeader) -> SheetReceipt:
        return write(request, x_csrf_token, issue, "edit", body, pick_id)

    @router.delete("/issues/{issue}/picks/{pick_id}", operation_id="removePick", summary="截止前删除一注号码")
    def remove(issue: Code, pick_id: UUID, body: SheetMutation, request: Request,
               x_csrf_token: CsrfHeader) -> SheetReceipt:
        return write(request, x_csrf_token, issue, "remove", body, pick_id)

    app.include_router(router)
