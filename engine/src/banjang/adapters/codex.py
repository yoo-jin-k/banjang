import json
from collections.abc import Callable
from pathlib import Path

from ..billing import BillingMode, agent_env
from ..runner import CommandResult, run_command
from ..tools import find_tool
from .base import USAGE_LIMIT_MARKERS, AgentResult, AgentStatus, token_count


def build_codex_args(
    prompt: str,
    cwd: Path,
    model: str | None = None,
    *,
    read_only: bool = False,
    skip_git_check: bool = False,
) -> list[str]:
    args = [
        "codex",
        "exec",
        # 반장의 지시만 따르도록 개인 설정과 규칙을 제외하며, 반장 전용 지침은 추후 추가할 예정입니다.
        "--ignore-user-config",
        "--ignore-rules",
        "--json",
        "--ephemeral",
        "-s",
        "read-only" if read_only else "workspace-write",
        "-C",
        str(cwd),
    ]
    if skip_git_check:
        args.append("--skip-git-repo-check")
    if model is not None:
        args.extend(["-m", model])
    if prompt.startswith("-"):
        # 작업 설명이 실행 옵션으로 해석되지 않도록 구분합니다.
        args.append("--")
    args.append(prompt)
    return args


def parse_codex_output(raw: CommandResult) -> AgentResult:
    if raw.error:
        if raw.error.startswith("시간 초과:"):
            return AgentResult(AgentStatus.NOT_RUN, "에이전트 실행 시간 초과")
        return AgentResult(AgentStatus.NOT_RUN, "에이전트 실행 불가")

    failed = raw.exit_code != 0
    summary = ""
    used = window = None
    for line in raw.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("type") in ("error", "turn.failed"):
            failed = True
        elif event.get("type") == "turn.completed":
            usage = event.get("usage")
            used = token_count(usage, "input_tokens")
            window = token_count(usage, "context_window") or token_count(
                event, "context_window"
            )
        elif event.get("type") == "item.completed":
            item = event.get("item")
            if (
                isinstance(item, dict)
                and item.get("type") == "agent_message"
                and isinstance(item.get("text"), str)
            ):
                summary = item["text"]

    if failed:
        text = f"{raw.stdout}\n{raw.stderr}".lower()
        if any(marker in text for marker in USAGE_LIMIT_MARKERS):
            return AgentResult(AgentStatus.USAGE_LIMITED, "사용량 제한")
        return AgentResult(AgentStatus.FAILED, "에이전트 실행 오류")
    return AgentResult(
        AgentStatus.SUCCESS,
        summary,
        raw=raw,
        context_tokens=used,
        context_window=window or None,
    )


def run_agent(
    prompt: str,
    cwd: Path,
    timeout: float = 300,
    *,
    model: str | None = None,
    read_only: bool = False,
    skip_git_check: bool = False,
    billing: BillingMode = BillingMode.SUBSCRIPTION,
    check_running: Callable[[], None] | None = None,
) -> AgentResult:
    options = {"check_running": check_running} if check_running else {}
    env = agent_env(billing)
    path = find_tool("codex", env)
    if path is None:
        reason = "에이전트 실행 파일을 찾을 수 없습니다."
        return AgentResult(AgentStatus.NOT_RUN, reason)
    args = build_codex_args(
        prompt, cwd, model, read_only=read_only, skip_git_check=skip_git_check
    )
    args[0] = path
    raw = run_command(args, cwd, timeout=timeout, env=env, **options)
    return parse_codex_output(raw)
