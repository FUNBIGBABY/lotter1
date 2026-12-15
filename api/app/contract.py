"""Run python -m app.contract in api/ to regenerate the checked-in contract."""

import json
from pathlib import Path

from .assistant_models import MockAdapter
from .assistant_runtime import AssistantRuntime
from .auth import add_auth_routes
from .conversations import add_conversation_routes
from .draw_status import add_draw_status
from .main import create_app
from .sheets import add_sheet_routes
from .sync_http import add_sync_routes

PATH = Path(__file__).resolve().parents[1] / "openapi.json"


def schema_text() -> str:
    # Describe all supported endpoints without enabling login in a guest server.
    api = create_app(assistant=AssistantRuntime(MockAdapter()))
    add_auth_routes(api, None)
    add_sheet_routes(api, None, None)
    add_sync_routes(api, None, None)
    add_conversation_routes(api, None, None, None)
    add_draw_status(api, None)
    return json.dumps(api.openapi(), ensure_ascii=False, indent=2, sort_keys=True) + "\n"


if __name__ == "__main__":
    PATH.write_text(schema_text(), encoding="utf-8", newline="\n")
