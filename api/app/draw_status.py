"""Read-only live publication status. No HTTP request can schedule a fetch."""

from collections.abc import Callable
from typing import Literal

from fastapi import FastAPI, Request
from pydantic import AwareDatetime, Field

from .models import Code, Failure, Model
from .service import ApiError


class DrawUpdate(Model):
    generation: int = Field(ge=0)
    latest_code: Code | None
    verified_count: int = Field(ge=0)
    checked_at: AwareDatetime | None
    last_success_at: AwareDatetime | None
    next_check_at: AwareDatetime | None
    status: Literal["ok", "offline", "review", "waiting", "updating"]
    issues: list[str]
    sources: list[str] = ["广西福彩", "上海福彩"]


def add_draw_status(api: FastAPI, read: Callable[[], DrawUpdate] | None):
    @api.get("/api/v1/draw-update", operation_id="getDrawUpdate", summary="读取本机真实开奖更新状态",
             responses={422: {"model": Failure}, 503: {"model": Failure}})
    def status(request: Request) -> DrawUpdate:
        if request.query_params:
            raise ApiError(422, "INVALID_QUERY", "状态接口不接受查询参数")
        if read is None:
            raise ApiError(503, "SNAPSHOT_UNAVAILABLE", "暂时无法获取更新状态", True)
        return read()
