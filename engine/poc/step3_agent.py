"""PoC 3단계: Worktree에서 AI 에이전트를 비대화형으로 실행하기

목표: 작업 전용 Worktree에서 `claude -p`를 JSON 출력 모드로 실행하고,
      시간 제한 안에 결과를 받아 성공, 실패, 사용량 제한을 구분한다.

안전장치
- 시간 제한(기본 300초)을 넘기면 프로세스를 종료합니다.
- 파일 읽기와 편집 도구만 허용하고 셸 명령(Bash)은 막습니다.
- 현재 세션에 묶이는 환경변수는 빼고 실행합니다.

실행: (engine 폴더에서) uv run python poc/step3_agent.py
주의: 실행할 때마다 AI 사용량이 차감됩니다.
"""

import json
import os
from dataclasses import dataclass
from enum import Enum
from pathlib import Path

from step1_run import PLAYGROUND, CommandResult, run_command
from step2_worktree import create_worktree, git, remove_worktree, snapshot

AGENT_TIMEOUT_SECONDS = 300
ALLOWED_TOOLS = "Read Edit Write Glob Grep"
USAGE_LIMIT_MARKERS = ("usage limit", "rate limit", "limit reached", "quota")


class AgentStatus(Enum):
    SUCCESS = "success"
    FAILED = "failed"  # 에이전트가 오류로 끝났거나 결과를 해석할 수 없음
    USAGE_LIMITED = "usage_limited"  # 사용량 제한, 재시도해도 소용없음
    NOT_RUN = "not_run"  # 실행 파일이 없거나 시간 초과


@dataclass
class AgentResult:
    status: AgentStatus
    summary: str
    cost_usd: float | None = None
    turns: int | None = None
    duration_ms: int | None = None
    raw: CommandResult | None = None


def agent_env() -> dict[str, str]:
    # 이 PoC를 다른 Claude 세션 안에서 돌리면 세션 연결용 변수가 물려집니다.
    # 자식 에이전트가 부모 세션에 붙지 않도록 해당 변수만 뺍니다. 로그인 정보는 그대로 씁니다.
    blocked = (
        "CLAUDECODE",
        "CLAUDE_CODE_",
        "CLAUDE_PID",
        "CLAUDE_AGENT_SDK",
        "CLAUDE_EFFORT",
    )
    return {k: v for k, v in os.environ.items() if not k.startswith(blocked)}


def build_claude_args(prompt: str, model: str = "sonnet") -> list[str]:
    return [
        "claude",
        "-p",
        prompt,
        "--output-format",
        "json",
        "--model",
        model,
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        ALLOWED_TOOLS,
        "--disallowedTools",
        "Bash",
        "--no-session-persistence",
    ]


def parse_agent_output(raw: CommandResult) -> AgentResult:
    """프로세스 결과를 엔진이 판단할 수 있는 상태 하나로 바꿉니다.

    입출력과 분리된 순수 함수라서 실제 AI를 부르지 않고도 테스트할 수 있습니다.
    """
    if raw.error:
        return AgentResult(AgentStatus.NOT_RUN, raw.error, raw=raw)

    text = f"{raw.stdout}\n{raw.stderr}".lower()
    try:
        data = json.loads(raw.stdout)
    except json.JSONDecodeError:
        # JSON이 아니어도 사용량 제한 문구가 있으면 재시도하지 않도록 따로 분류합니다.
        if any(marker in text for marker in USAGE_LIMIT_MARKERS):
            return AgentResult(AgentStatus.USAGE_LIMITED, raw.stderr.strip(), raw=raw)
        return AgentResult(
            AgentStatus.FAILED,
            f"JSON 해석 실패(종료 코드 {raw.exit_code}): {raw.stderr.strip()[:200]}",
            raw=raw,
        )

    summary = str(data.get("result", ""))
    meta = {
        "cost_usd": data.get("total_cost_usd"),
        "turns": data.get("num_turns"),
        "duration_ms": data.get("duration_ms"),
    }
    if data.get("is_error") or raw.exit_code != 0:
        if any(marker in summary.lower() for marker in USAGE_LIMIT_MARKERS):
            return AgentResult(AgentStatus.USAGE_LIMITED, summary, raw=raw, **meta)
        return AgentResult(AgentStatus.FAILED, summary, raw=raw, **meta)
    return AgentResult(AgentStatus.SUCCESS, summary, raw=raw, **meta)


def run_agent(
    prompt: str, cwd: Path, timeout: float = AGENT_TIMEOUT_SECONDS
) -> AgentResult:
    raw = run_command(build_claude_args(prompt), cwd, timeout=timeout, env=agent_env())
    return parse_agent_output(raw)


TASK = (
    "calc.py의 divide 함수가 b가 0이면 ValueError('0으로 나눌 수 없습니다')를 "
    "발생시키도록 고치고, test_calc.py에 이 동작을 확인하는 테스트 하나를 추가하세요. "
    "다른 파일은 바꾸지 마세요."
)


def main() -> None:
    before = snapshot(PLAYGROUND)
    wt = create_worktree(PLAYGROUND)
    print(f"Worktree: {wt.path}")
    try:
        result = run_agent(TASK, wt.path)
        print(f"\n상태: {result.status.value}")
        print(f"요약: {result.summary}")
        print(f"턴 수: {result.turns}, 걸린 시간(ms): {result.duration_ms}")
        print(f"보고된 비용(USD): {result.cost_usd}")
        print(
            f"\n변경 파일:\n{git(wt.path, 'status', '--porcelain').rstrip() or '(없음)'}"
        )
        print(f"\n변경 내용:\n{git(wt.path, 'diff').rstrip() or '(없음)'}")
    finally:
        # 실패하거나 시간 초과가 나도 실험용 Worktree는 반드시 정리합니다.
        remove_worktree(wt)
    print(f"\n원본 HEAD와 변경 목록 동일: {before == snapshot(PLAYGROUND)}")


if __name__ == "__main__":
    main()
