"""Explicit opt-in to the paid, bounded local trial. Imported only in DeepSeek mode."""

import os
import re
from pathlib import Path

from .assistant_provider import ProviderAdapter
from .assistant_runtime import AssistantRuntime
from .deepseek_budget import BudgetError, DeepSeekBudget

KEY_FILE = Path(__file__).resolve().parents[1] / "var" / "deepseek.key"
NOTICE = ("DeepSeek Flash · 本机有限试用 · 每次确认后会向 DeepSeek 发送动作、汇总统计和必要的号码约束。"
          "自然语言提问另需确认本次原文，追问还需确认所选答复摘录及候选号码。"
          "API 可能计费，当前工作区累计最多尝试 50 次，失败与超时也计入。")


def _key() -> str:
    value = os.environ.get("DEEPSEEK_API_KEY")
    if not value and os.name == "nt":
        # A newly configured Windows user variable may postdate this terminal.
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as env:
                value, kind = winreg.QueryValueEx(env, "DEEPSEEK_API_KEY")
                if kind != winreg.REG_SZ:
                    value = None
        except OSError:
            pass
    if not value:
        try:
            if KEY_FILE.resolve() == KEY_FILE and KEY_FILE.is_file() and KEY_FILE.stat().st_size <= 512:
                value = KEY_FILE.read_text(encoding="utf-8-sig").strip()
        except (OSError, UnicodeError):
            pass
    if not value or not re.fullmatch(r"[a-zA-Z0-9_.-]{12,256}", value):
        raise SystemExit("请在本机配置 DEEPSEEK_API_KEY 或 api/var/deepseek.key。未发起请求。")
    return value


def live_runtime(*, max_input_bytes: int | None = None, max_output_tokens: int = 512,
                 personal: bool = False) -> AssistantRuntime:
    from .deepseek_transport import DeepSeekTransport

    key = _key()
    if personal:
        from .agent_modes import MODES
        from .personal_budget import PersonalBudget
        budget = PersonalBudget()
        timeout = max(mode.timeout_seconds for mode in MODES.values())
    else:
        budget = DeepSeekBudget()
        timeout = 20
    try:
        budget.snapshot()
    except BudgetError:
        raise SystemExit("DeepSeek 试用账本不可用，请先核对本机记录。未发起请求。") from None
    adapter = ProviderAdapter(DeepSeekTransport(key, budget), max_input_bytes=max_input_bytes,
                              max_output_tokens=max_output_tokens)
    return AssistantRuntime(adapter, enabled=True, max_concurrency=1, timeout_seconds=timeout, deepseek_budget=budget)
