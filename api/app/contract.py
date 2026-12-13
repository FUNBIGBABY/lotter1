"""Run python -m app.contract in api/ to regenerate the checked-in contract."""

import json
from pathlib import Path

from .main import app

PATH = Path(__file__).resolve().parents[1] / "openapi.json"


def schema_text() -> str:
    return json.dumps(app.openapi(), ensure_ascii=False, indent=2, sort_keys=True) + "\n"


if __name__ == "__main__":
    PATH.write_text(schema_text(), encoding="utf-8", newline="\n")
