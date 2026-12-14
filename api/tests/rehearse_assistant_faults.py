"""Run a complete simulated day over in-process HTTP. No credentials, ports or external transport."""

import argparse
import asyncio
from datetime import datetime
from uuid import uuid4

from app.assistant_provider import local_adapter
from app.assistant_quota import MemoryLedger, Policy, QuotaService
from app.assistant_report import as_text, export_html
from app.assistant_runtime import AssistantRuntime
from app.assistant_trial import switch_assistant
from app.main import create_app
from app.models import BEIJING
from app.source import sample_feed
from tests.test_assistant_metering import body, check, error, guest, send


class Scenarios:
    def __init__(self):
        self.pending = iter(("ok", "ok", "invalid", "unavailable", "key-invalid", "balance-low", "timeout"))
        self.calls = 0

    async def generate(self, context):
        self.calls += 1
        return await local_adapter(next(self.pending)).generate(context)


async def rehearse():
    fixtures = Scenarios()
    runtime = AssistantRuntime(fixtures, enabled=True, timeout_seconds=0.1)
    instant = datetime.now(BEIJING)
    meter = QuotaService(MemoryLedger(), Policy(guest_limit=4, budget_units=6), clock=lambda: instant)
    app = create_app(sample_feed("before"), assistant=runtime, quota=meter)
    async with app.router.lifespan_context(app), guest(app) as http:
        await check(http, 4)
        key = uuid4()
        body(await send(http, key))
        error(await send(http, key), 409, "REQUEST_COMPLETED")
        body(await send(http, action="analyze"))
        error(await send(http), 502, "INVALID_SUGGESTION")
        for _ in range(3):
            error(await send(http), 503, "ASSISTANT_UNAVAILABLE")
        await check(http, 2)
        error(await send(http), 504, "ASSISTANT_TIMEOUT")
        await check(http, 1, pending=1, available=False)
        error(await send(http), 429, "BUDGET_EXHAUSTED")
        await asyncio.to_thread(switch_assistant, app, False)
        error(await send(http), 503, "ASSISTANT_DISABLED")
        assert not (await check(http, 1, pending=1, available=False))["enabled"]
        assert body(await http.get("state"))["current_issue"]
        await asyncio.to_thread(switch_assistant, app, True)
        assert (await check(http, 1, pending=1, available=False))["enabled"]
        report = app.state.assistant_report.snapshot()
        assert fixtures.calls == 7
        counts = report["http_process"]
        assert (counts["requests"], counts["success"], counts["failed"]) == (10, 2, 8)
        assert counts["reasons"] == dict(DUPLICATE=1, INVALID_SUGGESTION=1, ASSISTANT_UNAVAILABLE=1,
                                         PROVIDER_AUTH=1, PROVIDER_BALANCE=1, ASSISTANT_TIMEOUT=1,
                                         BUDGET_EXHAUSTED=1, ASSISTANT_DISABLED=1)
        assert report["ledger"] == dict(success=2, failed=4, reserved=0, uncertain=1, charged_units=3,
                                        held_units=2, remaining_units=1, used_percent=83.3, can_reserve=False)
        return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--html", action="store_true", help="Also save a standalone private HTML report")
    args = parser.parse_args()
    data = asyncio.run(rehearse())
    print(as_text(data))
    if args.html:
        print(export_html(data))
