import json
from pathlib import Path

from ..billing import BillingMode, agent_env
from ..runner import CommandResult, run_command
from .base import AgentResult, AgentStatus

AGENT_TIMEOUT_SECONDS = 300
ALLOWED_TOOLS = "Read Edit Write Glob Grep"
USAGE_LIMIT_MARKERS = ("usage limit", "rate limit", "limit reached", "quota")


def build_claude_args(
    prompt: str, model: str = "sonnet", *, read_only: bool = False
) -> list[str]:
    args = [
        "claude",
        "-p",
        prompt,
        "--output-format",
        "json",
        "--model",
        model,
        "--permission-mode",
        "dontAsk" if read_only else "acceptEdits",
        "--allowedTools",
        "Read Glob Grep" if read_only else ALLOWED_TOOLS,
        "--disallowedTools",
        "Bash Edit Write NotebookEdit" if read_only else "Bash",
        "--no-session-persistence",
    ]
    if read_only:
        args.extend(["--tools", "Read,Glob,Grep"])
    return args


def parse_agent_output(raw: CommandResult) -> AgentResult:
    """프로세스 결과를 엔진이 판단할 수 있는 상태 하나로 바꿉니다.

    입출력과 분리된 순수 함수라서 실제 AI를 부르지 않고도 테스트할 수 있습니다.
    """
    if raw.error:
        return AgentResult(AgentStatus.NOT_RUN, "에이전트 실행 불가")

    text = f"{raw.stdout}\n{raw.stderr}".lower()
    try:
        data = json.loads(raw.stdout)
    except json.JSONDecodeError:
        # JSON이 아니어도 사용량 제한 문구가 있으면 재시도하지 않도록 따로 분류합니다.
        if any(marker in text for marker in USAGE_LIMIT_MARKERS):
            return AgentResult(AgentStatus.USAGE_LIMITED, "사용량 제한")
        return AgentResult(
            AgentStatus.FAILED,
            f"JSON 해석 실패(종료 코드 {raw.exit_code})",
        )

    if not isinstance(data, dict):
        return AgentResult(AgentStatus.FAILED, "응답 객체가 없습니다.")
    summary = str(data.get("result", ""))
    cost = data.get("total_cost_usd")
    meta = {
        "cost_usd": cost if type(cost) in (int, float) else None,
        "turns": data.get("num_turns"),
        "duration_ms": data.get("duration_ms"),
    }
    if data.get("is_error") or raw.exit_code != 0:
        if any(marker in summary.lower() for marker in USAGE_LIMIT_MARKERS):
            return AgentResult(AgentStatus.USAGE_LIMITED, "사용량 제한", **meta)
        return AgentResult(AgentStatus.FAILED, "에이전트 실행 오류", **meta)
    return AgentResult(AgentStatus.SUCCESS, summary, raw=raw, **meta)


def run_agent(
    prompt: str,
    cwd: Path,
    timeout: float = AGENT_TIMEOUT_SECONDS,
    *,
    model: str = "sonnet",
    read_only: bool = False,
    billing: BillingMode = BillingMode.SUBSCRIPTION,
) -> AgentResult:
    raw = run_command(
        build_claude_args(prompt, model, read_only=read_only),
        cwd,
        timeout=timeout,
        env=agent_env(billing),
    )
    return parse_agent_output(raw)
