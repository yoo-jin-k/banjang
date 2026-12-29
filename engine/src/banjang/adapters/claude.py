import json
from collections.abc import Callable
from pathlib import Path

from ..billing import BillingMode, agent_env
from ..runner import CommandResult, run_command
from ..tools import find_tool
from .base import USAGE_LIMIT_MARKERS, AgentResult, AgentStatus, token_count

AGENT_TIMEOUT_SECONDS = 300
ALLOWED_TOOLS = "Read Edit Write Glob Grep"
BLOCKED_COMMANDS = (
    "git commit",
    "git push",
    "git merge",
    "git reset",
    "git checkout",
    "rm",
)


def build_claude_args(
    prompt: str,
    model: str | None = None,
    *,
    read_only: bool = False,
    add_dir: Path | None = None,
    allowed_commands: list[str] | None = None,
) -> list[str]:
    allowed = "Read Glob Grep" if read_only else ALLOWED_TOOLS
    denied = "Bash Edit Write NotebookEdit" if read_only else "Bash"
    mode = "dontAsk" if read_only else "acceptEdits"
    if not read_only and allowed_commands:
        # acceptEdits는 일부 파일 조작 명령도 자동 승인하므로 추가 승인을 차단합니다.
        mode = "dontAsk"
        allowed += "".join(f" Bash({cmd}:*)" for cmd in allowed_commands)
        denied = " ".join(f"Bash({cmd}:*)" for cmd in BLOCKED_COMMANDS)
    args = [
        "claude",
        "-p",
        prompt,
        "--output-format",
        "json",
        "--model",
        model if model is not None else "sonnet",
        "--permission-mode",
        mode,
        "--allowedTools",
        allowed,
        "--disallowedTools",
        denied,
        "--no-session-persistence",
    ]
    if read_only:
        args.extend(["--tools", "Read,Glob,Grep"])
    if add_dir is not None:
        args.extend(["--add-dir", str(add_dir)])
    return args


def parse_agent_output(raw: CommandResult) -> AgentResult:
    """프로세스 결과를 엔진이 판단할 수 있는 상태 하나로 바꿉니다.

    입출력과 분리된 순수 함수라서 실제 AI를 부르지 않고도 테스트할 수 있습니다.
    """
    if raw.error:
        if raw.error.startswith("시간 초과:"):
            return AgentResult(AgentStatus.NOT_RUN, "에이전트 실행 시간 초과")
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
    usage = data.get("usage")
    counts = [
        token_count(usage, key)
        for key in (
            "input_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
        )
    ]
    models = data.get("modelUsage")
    windows = {
        size
        for item in (models.values() if isinstance(models, dict) else [])
        if (size := token_count(item, "contextWindow"))
    }
    meta = {
        "context_tokens": sum(counts) if None not in counts else None,
        "context_window": windows.pop() if len(windows) == 1 else None,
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
    model: str | None = None,
    read_only: bool = False,
    add_dir: Path | None = None,
    billing: BillingMode = BillingMode.SUBSCRIPTION,
    allowed_commands: list[str] | None = None,
    check_running: Callable[[], None] | None = None,
) -> AgentResult:
    options = {"check_running": check_running} if check_running else {}
    env = agent_env(billing)
    path = find_tool("claude", env)
    if path is None:
        reason = "에이전트 실행 파일을 찾을 수 없습니다."
        return AgentResult(AgentStatus.NOT_RUN, reason)
    args = build_claude_args(
        prompt,
        model,
        read_only=read_only,
        add_dir=add_dir,
        allowed_commands=allowed_commands,
    )
    args[0] = path
    raw = run_command(args, cwd, timeout=timeout, env=env, **options)
    return parse_agent_output(raw)
