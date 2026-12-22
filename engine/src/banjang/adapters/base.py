from dataclasses import dataclass
from enum import Enum

from ..runner import CommandResult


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
