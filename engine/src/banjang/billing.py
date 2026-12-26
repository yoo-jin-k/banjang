import json
import os
import subprocess
from collections.abc import Mapping
from enum import Enum
from pathlib import Path
from subprocess import run as run_status
from typing import Literal

from pydantic import BaseModel, ConfigDict

from .tools import find_tool, with_search_path


class BillingMode(str, Enum):
    SUBSCRIPTION = "subscription"
    API_KEY = "api_key"


KEY_NAMES = frozenset(
    {
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "CODEX_ACCESS_TOKEN",
        # 확인 필요: 설치된 CLI 도움말에 없어 예방적으로 제외합니다.
        "ANTHROPIC_AUTH_TOKEN",
        "CODEX_API_KEY",
    }
)


def subscription_env(base_env: Mapping[str, str]) -> dict[str, str]:
    return {k: base_env[k] for k in base_env if k.upper() not in KEY_NAMES}


def agent_env(mode: BillingMode = BillingMode.SUBSCRIPTION) -> dict[str, str]:
    # 자식 프로세스가 부모 세션에 연결되지 않도록 세션 변수를 제외합니다.
    blocked = (
        "CLAUDECODE",
        "CLAUDE_CODE_",
        "CLAUDE_PID",
        "CLAUDE_AGENT_SDK",
        "CLAUDE_EFFORT",
    )
    env = os.environ if mode is BillingMode.API_KEY else subscription_env(os.environ)
    filtered = {k: v for k, v in env.items() if not k.startswith(blocked)}
    return with_search_path(filtered)


AgentName = Literal["claude", "codex"]
Method = Literal["subscription", "api_key", "unknown", "not_logged_in", "not_installed"]
COMMANDS = {
    "claude": ["claude", "auth", "status", "--json"],
    "codex": ["codex", "login", "status"],
}
DETAILS = {
    "subscription": "구독 계정 로그인 방식입니다.",
    "api_key": "API 키 인증입니다. 구독 계정으로 로그인해 주세요.",
    "unknown": "인증 방식을 확인할 수 없습니다. 별도 과금 가능성이 있습니다.",
    "not_logged_in": "구독 계정으로 로그인해 주세요.",
    "not_installed": "실행 파일을 찾을 수 없습니다.",
}


class AuthCheck(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent: AgentName
    method: Method
    detail: str
    path: str | None = None


class Status(BaseModel):
    model_config = ConfigDict(extra="forbid")
    billing_mode: BillingMode
    agents: list[AuthCheck]


def parse_status(agent: AgentName, stdout: str, stderr: str, code: int) -> Method:
    # 상태 출력에 계정 정보와 키 일부가 포함될 수 있어 판정만 반환합니다.
    if agent == "claude":
        try:
            data = json.loads(stdout)
        except (ValueError, RecursionError):
            return "unknown"
        if not isinstance(data, dict):
            return "unknown"
        if data.get("loggedIn") is False:
            return "not_logged_in"
        method = data.get("authMethod")
        source = data.get("apiKeySource")
        has_key = source not in (None, "", "none")
        if method in ("api_key", "apiKey", "api-key") or has_key:
            return "api_key"
        if code == 0 and data.get("loggedIn") is True and method == "claude.ai":
            return "subscription"
    else:
        lines = {line.strip().lower() for line in f"{stdout}\n{stderr}".splitlines()}
        if any(line.startswith("logged in using an api key") for line in lines):
            return "api_key"
        if "not logged in" in lines:
            return "not_logged_in"
        if code == 0 and "logged in using chatgpt" in lines:
            return "subscription"
    return "unknown"


def check_auth(agent: AgentName, cwd: Path | None = None) -> AuthCheck:
    env = agent_env()
    path = find_tool(agent, env)
    if path is None:
        return AuthCheck(
            agent=agent, method="not_installed", detail=DETAILS["not_installed"]
        )
    try:
        result = run_status(
            [path, *COMMANDS[agent][1:]],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        method = parse_status(agent, result.stdout, result.stderr, result.returncode)
    except FileNotFoundError:
        method = "not_installed" if cwd is None or cwd.is_dir() else "unknown"
    except (OSError, subprocess.SubprocessError, UnicodeError):
        method = "unknown"
    return AuthCheck(agent=agent, method=method, detail=DETAILS[method], path=path)


def status() -> Status:
    return Status(
        billing_mode=BillingMode.SUBSCRIPTION,
        agents=[check_auth("claude"), check_auth("codex")],
    )


class BillingError(ValueError):
    pass


def require_subscription(check: AuthCheck) -> None:
    if check.method in ("api_key", "not_logged_in", "not_installed"):
        raise BillingError(f"{check.agent} 구독 모드 실행 거부: {check.detail}")
