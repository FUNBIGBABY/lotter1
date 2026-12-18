"""Authenticate a user-visible excerpt without a server-side conversation cache."""

import hmac
import json
import secrets

from .assistant_models import ReplyReference, SuggestionInput, SuggestionResult
from .service import ApiError


class ReplySigner:
    def __init__(self) -> None:
        self._key = secrets.token_bytes(32)

    def _token(self, scope: str, subject: bytes, epoch: int, fields: dict) -> str:
        payload = json.dumps([scope, subject.hex(), epoch, fields], sort_keys=True,
                             separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        return hmac.digest(self._key, payload, "sha256").hex()

    def attach(self, result: SuggestionResult, scope: str | None, subject: bytes, epoch: int) -> None:
        if result.simulated or result.candidates is not None or result.history_result or not scope:
            return
        fields = dict(issue=result.issue, generation=result.generation, from_issue=result.from_issue,
                      to_issue=result.to_issue, answer=result.explanation[:96].rstrip(),
                      candidate=result.candidate.model_dump() if result.candidate else None)
        if result.plan is not None:
            # Preserve the exact legacy fields for replies without a plan.
            fields["plan"] = result.plan.model_dump(mode="json")
        result.reference = ReplyReference(**fields, token=self._token(scope, subject, epoch, fields))

    def verify(self, data: SuggestionInput, scope: str | None, subject: bytes, epoch: int) -> None:
        ref = data.reference
        if ref is None:
            return
        if (not scope or ref.issue != data.issue or ref.generation != data.generation or
                not hmac.compare_digest(ref.token, self._token(scope, subject, epoch,
                                                               ref.model_dump(mode="json", exclude={"token"})))):
            raise ApiError(409, "REFERENCE_UNAVAILABLE", "这条回复已失效，请重新选择当前会话和期次的回复")
