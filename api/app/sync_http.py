"""Incremental changes and individual account draft, favorite and analysis updates."""

from typing import Annotated, Literal, Self
from uuid import UUID

from fastapi import APIRouter, FastAPI, Query, Request
from pydantic import Field, model_validator

from . import guest_import, sync_store
from .account_rollout import AccountRoute
from .auth import AuthError, AuthFailure, AuthService, CsrfHeader
from .guest_import import ImportInput, ImportResult
from .models import Code, Model, Revision
from .sheet_store import SheetStore
from .sheets import SheetMutation, Version, account
from .sync_models import RecordId, SyncAnalysis, SyncDraft, SyncFavorite


class SyncAnalysisRecord(SyncAnalysis):
    updatedAt: Version = Field(description="服务器保存时间，Unix 毫秒")


class DraftInput(SheetMutation):
    value: SyncDraft | None


class FavoriteInput(SheetMutation):
    value: SyncFavorite | None


class AnalysisInput(SheetMutation):
    value: SyncAnalysis | None


class SyncChange(Model):
    entity: Literal["draft", "favorite", "analysis", "sheet"]
    key: str = Field(description="主草稿使用期号，并存草稿使用 期号:副本UUID。收藏使用 UUID，其他使用期号")
    version: Revision
    removed: bool
    history_deleted: bool | None = Field(default=None, exclude_if=lambda flag: not flag,
                                        description="仅分析随该期选号历史一并删除时返回 true")
    value: SyncDraft | SyncFavorite | SyncAnalysisRecord | None = Field(
        description="删除和号码单通知返回 null，号码单详情另行读取")

    @model_validator(mode="after")
    def check_payload(self) -> Self:
        if self.history_deleted and (self.entity != "analysis" or not self.removed):
            raise ValueError("仅已删除的分析可标记为随选号历史删除")
        if self.removed or self.entity == "sheet":
            if self.value is not None:
                raise ValueError("删除记录和号码单通知不能携带数据")
        else:
            expected = {"draft": SyncDraft, "favorite": SyncFavorite, "analysis": SyncAnalysisRecord}
            if not isinstance(self.value, expected[self.entity]):
                raise ValueError("同步内容与记录类型不匹配")
        return self


class SyncPage(Model):
    request_id: UUID
    cursor: Version
    reset: bool
    more: bool
    changes: list[SyncChange]


class SyncReceipt(Model):
    request_id: UUID
    revision: Revision
    replayed: bool
    change: SyncChange


def add_sync_routes(app: FastAPI, auth: AuthService | None, sheets: SheetStore | None) -> None:
    router = APIRouter(prefix="/api/v1/me", route_class=AccountRoute, responses={
        status: {"model": AuthFailure} for status in (403, 409, 422, 500, 503)
    })

    @router.post("/imports", operation_id="importGuest", summary="导入已确认的本机记录，重试同一请求返回原始逐项结果")
    def import_guest(body: ImportInput, request: Request, x_csrf_token: CsrfHeader) -> ImportResult:
        store, user_id = account(auth, sheets, request, x_csrf_token)
        result = guest_import.apply(store, user_id, body)
        return ImportResult(request_id=request.state.request_id, **result)

    @router.get("/changes", operation_id="getChanges", summary="按账号版本读取变化，首次或旧游标返回完整记录")
    def read_changes(request: Request, x_csrf_token: CsrfHeader,
                     after: Annotated[int | None, Query(ge=0, le=2**53 - 1)] = None,
                     limit: Annotated[int, Query(ge=1, le=100)] = 50) -> SyncPage:
        store, user_id = account(auth, sheets, request, x_csrf_token, allowed=("after", "limit"))
        for key, value in (("after", after), ("limit", limit)):
            if key in request.query_params and request.query_params[key] != str(value):
                raise AuthError("INVALID_QUERY")
        result = sync_store.changes(store, user_id, after=after, limit=limit)
        return SyncPage(request_id=request.state.request_id, **result)

    def write(request: Request, csrf: str, entity: str, key: str,
              body: DraftInput | FavoriteInput | AnalysisInput) -> SyncReceipt:
        store, user_id = account(auth, sheets, request, csrf)
        result = sync_store.mutate(
            store, user_id, entity, key, request_id=body.request_id,
            base_version=body.base_version, value=body.value.model_dump() if body.value is not None else None,
        )
        return SyncReceipt(request_id=request.state.request_id, **result)

    @router.put("/drafts/{issue}", operation_id="putDraft", summary="保存本期账号草稿，传 null 清空")
    def put_draft(issue: Code, body: DraftInput, request: Request, x_csrf_token: CsrfHeader) -> SyncReceipt:
        return write(request, x_csrf_token, "draft", issue, body)

    @router.put("/favorites/{favorite_id}", operation_id="putFavorite", summary="保存常用号码，传 null 删除")
    def put_favorite(favorite_id: RecordId, body: FavoriteInput, request: Request,
                     x_csrf_token: CsrfHeader) -> SyncReceipt:
        return write(request, x_csrf_token, "favorite", favorite_id, body)

    @router.put("/analyses/{issue}", operation_id="putAnalysis", summary="按目标期保存分析，传 null 清空")
    def put_analysis(issue: Code, body: AnalysisInput, request: Request, x_csrf_token: CsrfHeader) -> SyncReceipt:
        return write(request, x_csrf_token, "analysis", issue, body)

    app.include_router(router)
