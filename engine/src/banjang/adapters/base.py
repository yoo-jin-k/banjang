from dataclasses import dataclass
from enum import Enum

from ..runner import CommandResult

USAGE_LIMIT_MARKERS = ("usage limit", "rate limit", "limit reached", "quota")


class AgentStatus(Enum):
    SUCCESS = "success"
    FAILED = "failed"
    USAGE_LIMITED = "usage_limited"
    NOT_RUN = "not_run"


@dataclass
class AgentResult:
    status: AgentStatus
    summary: str
    cost_usd: float | None = None
    turns: int | None = None
    duration_ms: int | None = None
    raw: CommandResult | None = None
    context_tokens: int | None = None
    context_window: int | None = None


def token_count(data: object, key: str) -> int | None:
    value = data.get(key) if isinstance(data, dict) else None
    return value if type(value) is int and value >= 0 else None
