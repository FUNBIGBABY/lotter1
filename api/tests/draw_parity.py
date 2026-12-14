"""Compare the public ASGI contract of two frozen U02 snapshot readers."""

import asyncio
import json
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from uuid import UUID

import httpx

from app.guest import follow_release
from app.main import create_app
from app.models import MAX_HISTORY, Draws, Failure, ReplayHistory, ReplayReveal, Snapshot, State
from app.service import View
from app.source import FIXTURES, Feed, sample_feed

FIXTURE = json.loads((FIXTURES / "scenarios.json").read_text(encoding="utf8"))
ARCHIVE = Path(__file__).resolve().parents[1] / "examples" / "history.json"


def scenarios() -> Iterator[tuple[str, Snapshot, datetime, str]]:
    """Each case can be imported independently, including both sides of the cutoff."""
    for phase in ("before", "waiting", "published", "corrected"):
        feed = sample_feed(phase)
        target = "2026141" if phase in ("before", "waiting") else "2026142"
        yield phase, feed.read(), feed.now(), target

    archive = Snapshot.model_validate_json(ARCHIVE.read_bytes())
    review = archive.model_dump()
    review["issues"][1].update(result_state="review", review_reason="conflict",
                               result_observed_at=archive.published_at)
    yield "review", Snapshot.model_validate(review), archive.published_at, "2026143"

    year = archive.model_dump(mode="json")
    year["published_at"] = "2027-01-06T09:00:00+08:00"
    year["issues"] = year["issues"][-2:]
    for i, (row, fixture) in enumerate(zip(year["issues"], FIXTURE["holidayAndNewYear"], strict=True)):
        row.update(code=fixture["code"], draw_date=fixture["date"], sealed_at=year["published_at"],
                   previous_code=fixture["previousCode"] if i else None)
        row["revisions"][0].update(source_ref="fixture:year", checked_at=year["published_at"],
                                   reds=fixture["reds"], blue=fixture["blue"])
    snapshot = Snapshot.model_validate_json(json.dumps(year))
    yield "year", snapshot, snapshot.published_at, "2026150"
    yield "gap", archive, archive.published_at, "2026114"


def _client(feed: Feed, *, disabled: bool = False) -> httpx.AsyncClient:
    app = create_app(feed, check_entry=follow_release(None) if disabled else None)
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test/api/v1/")


async def _probe(feed: Feed, target: str, expected_hits: tuple[int, bool] | None) -> list[dict]:
    responses = []

    def check(response, model, status=200, error=None):
        assert response.status_code == status, response.request.url.path
        assert response.headers["cache-control"] == "no-store"
        body = model.model_validate_json(response.content)
        assert UUID(response.headers["x-request-id"]) == body.request_id
        if error:
            assert body.error.code == error
        # Python aware datetimes compare by instant. Preserve absent vs explicit null.
        responses.append(body.model_dump(exclude={"request_id"}, exclude_unset=True))
        return body

    replay = f"replay/{target}"
    async with _client(feed) as http:
        state = check(await http.get("state"), State)
        assert state.replay_enabled and state.server_now == feed.now()
        current = {"generation": state.generation}
        stale = {"generation": state.generation - 1 if state.generation > 1 else 2}
        window = {"from": state.history_from, "to": state.history_to}
        draws = check(await http.get("draws", params=window | current), Draws)
        check(await http.get("draws", params=window | stale), Failure, 409, "STALE_GENERATION")
        history = check(await http.get(f"{replay}/history"), ReplayHistory)
        reveal = check(await http.post(f"{replay}/reveal", params=current), ReplayReveal)
        check(await http.post(f"{replay}/reveal", params=stale), Failure, 409, "STALE_GENERATION")

        # The live window ends at the latest closed issue. Replay ends before
        # its target, which can itself fall outside the live window.
        rows = View(feed.read(), feed.now()).history
        assert draws.draws == rows[-MAX_HISTORY:] and len(draws.draws) == state.history_count
        index = next(i for i, row in enumerate(rows) if row.code == target)
        assert history.draws == rows[max(0, index - MAX_HISTORY):index]
        assert reveal.draw == rows[index]
        coordinates = {"code", "draw_date", "previous_code", "gap_before"}
        assert history.target.model_dump() == rows[index].model_dump(include=coordinates)
        following = rows[index + 1] if index + 1 < len(rows) else None
        if following and following.previous_code == target and following.result_state == "verified":
            assert reveal.next_target and reveal.next_target.model_dump() == following.model_dump(include=coordinates)
        else:
            assert reveal.next_target is None
        assert state.pending_issues == [row for row in rows if row.result_state != "verified"]
        for row in [*state.pending_issues, state.current_issue]:
            if row:
                assert row.result_state != "verified"
                assert row.reds == [] and row.blue is None
                assert row.version is None and row.result_checked_at is None

        if expected_hits is not None:
            pick = FIXTURE["a12Pick"]
            draw = reveal.draw
            hits = len(set(pick["reds"]).intersection(draw.reds)), pick["blue"] == draw.blue
            assert hits == expected_hits, "A12 hit count differs"

    async with _client(feed, disabled=True) as http:
        disabled = check(await http.get("state"), State)
        assert "replay_enabled" in disabled.model_fields_set and not disabled.replay_enabled
        check(await http.get(f"{replay}/history"), Failure, 403, "REPLAY_DISABLED")
        check(await http.post(f"{replay}/reveal", params=current), Failure, 403, "REPLAY_DISABLED")
    return responses


def compare_feeds(left: Feed, right: Feed, *, target: str,
                  expected_hits: tuple[int, bool] | None = None) -> dict[str, int]:
    assert left.now() == right.now()
    expected = asyncio.run(_probe(left, target, expected_hits))
    actual = asyncio.run(_probe(right, target, expected_hits))
    for index, (before, after) in enumerate(zip(expected, actual, strict=True), 1):
        assert before == after, f"HTTP response pair {index} differs"
    return {"http_pairs": len(actual), "hit_checks": int(expected_hits is not None)}
