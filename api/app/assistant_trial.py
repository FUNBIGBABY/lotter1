"""I01 loopback-only simulator. No provider keys, real data feeds or account store."""

import argparse
import logging

import uvicorn

from .assistant_models import MockAdapter
from .assistant_runtime import AssistantRuntime
from .main import create_app
from .source import sample_feed


def options(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--enable", action="store_true", help="Enable the local mock (off by default)")
    parser.add_argument("--port", type=int, default=8011)
    parser.add_argument("--phase", choices=("before", "waiting", "published", "corrected"), default="before")
    parser.add_argument("--scenario", choices=MockAdapter.scenarios, default="ok")
    parser.add_argument("--max-concurrency", type=int, choices=range(1, 5), default=1)
    parser.add_argument("--timeout-seconds", type=float, default=3.0)
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    if not 0.05 <= args.timeout_seconds <= 10:
        parser.error("timeout must be between 0.05 and 10 seconds")
    return args


def trial_app(args: argparse.Namespace):
    runtime = AssistantRuntime(MockAdapter(args.scenario), enabled=args.enable,
                               max_concurrency=args.max_concurrency, timeout_seconds=args.timeout_seconds)
    return create_app(sample_feed(args.phase), assistant=runtime)


def main() -> None:
    args = options()
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s %(message)s")
    logging.getLogger("app.assistant_http").setLevel(logging.INFO)
    print(f"Local simulator: http://127.0.0.1:{args.port} ({args.scenario if args.enable else 'off'})", flush=True)
    # No request URLs in access logs. Never accept an external bind address.
    uvicorn.run(trial_app(args), host="127.0.0.1", port=args.port,
                access_log=False, proxy_headers=False, log_level="warning")


if __name__ == "__main__":
    main()
