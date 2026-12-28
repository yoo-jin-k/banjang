import sys
from pathlib import Path

import pytest
import yaml

from banjang import billing
from banjang.adapters import claude
from banjang.adapters.base import AgentResult, AgentStatus
from banjang.git import git


@pytest.fixture
def flow(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-b", "main")
    git(repo, "config", "user.name", "test")
    git(repo, "config", "user.email", "test@example.com")
    git(repo, "config", "commit.gpgsign", "false")
    (repo / "a").write_text("old\n")
    git(repo, "add", "a")
    git(repo, "commit", "-m", "init")
    path = tmp_path / "flow.yaml"
    path.write_text(
        yaml.safe_dump(
            {
                "name": "fix",
                "repo": "repo",
                "task": "수정",
                "agent": {"model": "test", "timeout_seconds": 13},
                "tests": {
                    "command": [
                        sys.executable,
                        "-c",
                        "from pathlib import Path; assert Path('a').read_text().strip() == 'new'",
                    ]
                },
            }
        )
    )

    def fake(
        prompt,
        cwd: Path,
        *,
        model,
        timeout,
        billing,
        read_only=False,
        allowed_commands=None,
        check_running=None,
    ):
        assert cwd != repo and model == "test" and timeout == 13
        if read_only:
            assert allowed_commands is None and "테스트 명령:" not in prompt
            assert "+new" in prompt
            return AgentResult(
                AgentStatus.SUCCESS, '{"approved":true,"feedback":"통과"}'
            )
        assert allowed_commands
        assert allowed_commands[0].startswith(sys.executable + " -c ")
        (cwd / "a").write_text("new\n")
        (cwd / "b").write_text("added\n")
        return AgentResult(AgentStatus.SUCCESS, "완료", cost_usd=0.12)

    def authenticated(agent, cwd=None):
        return billing.AuthCheck(agent=agent, method="subscription", detail="테스트")

    monkeypatch.setattr(billing, "check_auth", authenticated)
    monkeypatch.setattr(claude, "run_agent", fake)
    return path
