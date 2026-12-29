import json
from unittest.mock import Mock

import pytest

from banjang.adapters import claude, codex
from banjang.adapters.base import AgentResult, AgentStatus
from banjang.billing import BillingMode
from banjang.lead import LeadError, parse_lead_reply, propose
from banjang.server.models import ChatMessage
from banjang.workflow import AgentChoice

TASK = {"id": "test-1", "task": "테스트 추가", "depends_on": []}
MESSAGES = [ChatMessage(role="user", text="테스트를 작성해 주세요")]


@pytest.mark.parametrize(
    "wrapper", ["{}", "```json\n{}\n```", "설명입니다. {오류} %s 끝"]
)
def test_parse(wrapper):
    data = {"reply": "제안", "tasks": [TASK]}
    summary = wrapper.replace("{}", "%s") % json.dumps(data)
    assert parse_lead_reply(summary).model_dump(exclude_none=True) == data


@pytest.mark.parametrize(
    "title", [None, 42, [], "", " ", "앞\n뒤", "끝\r", "a\0", "가" * 61]
)
def test_invalid_title_keeps_task(title):
    data = {"reply": "제안", "tasks": [dict(TASK, title=title)]}
    result = parse_lead_reply(json.dumps(data))
    assert result.tasks[0].model_dump() == dict(TASK, title=None, branch=None)


def test_task_title():
    data = {"reply": "제안", "tasks": [dict(TASK, title="가" * 60, branch=None)]}
    assert parse_lead_reply(json.dumps(data)).model_dump() == data


@pytest.mark.parametrize(
    "branch",
    [
        42,
        [],
        "feature/1bad",
        "feature/a__b",
        "feature/a_",
        "feature/a/b",
        "feature/" + "a" * 41,
        "fix/Login",
        "docs/readme\n",
        "test/readme",
        "docs/claude",
        "fix/codex_login",
        "feature/use-gpt-api",
        "refactor/openai",
        "docs/use_anthropic",
    ],
)
def test_invalid_branch_keeps_task(branch):
    data = {"reply": "제안", "tasks": [dict(TASK, branch=branch)]}
    result = parse_lead_reply(json.dumps(data))
    assert result.tasks[0].model_dump() == dict(TASK, title=None, branch=None)


@pytest.mark.parametrize(
    "branch",
    ["feature/file-viewer", "fix/login_timeout", "refactor/chat_screen", "docs/readme"],
)
def test_branch(branch):
    data = {"reply": "제안", "tasks": [dict(TASK, branch=branch)]}
    assert parse_lead_reply(json.dumps(data)).tasks[0].branch == branch.replace(
        "-", "_"
    )


def test_worker_command_instructions(tmp_path):
    fake = Mock(return_value=AgentResult(AgentStatus.SUCCESS, "답변"))
    propose(
        tmp_path, AgentChoice(kind="claude"), MESSAGES, workspace=tmp_path, invoke=fake
    )
    prompt = fake.call_args.args[0]
    assert "http:// 또는 https://로 시작하는 전체 주소" in prompt
    assert "앱 안에서 대화와 나란히" in prompt
    assert "확인하지 않았다고 밝히고 지어내지" in prompt
    assert "localhost 주소는 서버가 켜져 있어야" in prompt
    assert "엔진이 정한 테스트 명령 하나뿐" in prompt
    assert "지시문 끝에 자동으로 안내" in prompt
    assert "특정 테스트 명령이나 다른 셸 명령 실행을 직접 적지 마세요" in prompt
    assert "안내된 테스트 명령으로 확인해 보고" in prompt


def test_plain_text():
    assert parse_lead_reply("질문").model_dump() == {"reply": "질문", "tasks": []}
    assert parse_lead_reply('{"reply":"질문","tasks":[]}').reply == "질문"


@pytest.mark.parametrize(
    "tasks",
    [
        [dict(TASK, id=str(i)) for i in range(6)],
        [dict(TASK, id="Bad")],
        [TASK, TASK],
        [dict(TASK, task=" ")],
        [dict(TASK, task="a" * 4001)],
    ],
)
def test_invalid_tasks(tasks):
    result = parse_lead_reply(json.dumps({"reply": "답변", "tasks": tasks}))
    assert result.tasks == []
    assert result.reply == "답변\n작업 목록 형식이 올바르지 않아 제외했습니다."


@pytest.mark.parametrize(
    "kind, adapter, model", [("claude", claude, "sonnet"), ("codex", codex, None)]
)
def test_workspace_write(tmp_path, monkeypatch, kind, adapter, model):
    fake = Mock(return_value=AgentResult(AgentStatus.SUCCESS, "질문"))
    monkeypatch.setattr(claude, "run_agent", None)
    monkeypatch.setattr(codex, "run_agent", None)
    monkeypatch.setattr(adapter, "run_agent", fake)
    workspace = tmp_path / "chat"
    workspace.mkdir()
    reply = propose(tmp_path, AgentChoice(kind=kind), MESSAGES, workspace=workspace)
    assert reply.reply == "질문"
    assert reply.context.model_dump() == {
        "used": (len(fake.call_args.args[0]) + 1) // 2,
        "window": None,
        "source": "estimated",
    }
    assert f"사용자 폴더 {tmp_path}는 읽기만" in fake.call_args.args[0]
    assert fake.call_args.args[0].endswith("사용자: 테스트를 작성해 주세요")
    assert fake.call_args.kwargs == {
        "cwd": workspace,
        "model": model,
        "read_only": False,
        "timeout": 300,
        "billing": BillingMode.SUBSCRIPTION,
        **({"skip_git_check": True} if kind == "codex" else {"add_dir": tmp_path}),
    }


@pytest.mark.parametrize(
    "status, message",
    [
        (AgentStatus.FAILED, "응답"),
        (AgentStatus.NOT_RUN, "시작"),
        (AgentStatus.USAGE_LIMITED, "한도"),
    ],
)
def test_public_error(tmp_path, status, message):
    fake = Mock(return_value=AgentResult(status, "원문"))
    with pytest.raises(LeadError, match=message) as exc:
        propose(
            None, AgentChoice(kind="claude"), MESSAGES, workspace=tmp_path, invoke=fake
        )
    assert "원문" not in str(exc.value)


def test_workspace_options(tmp_path):
    args = claude.build_claude_args("task", add_dir=tmp_path)
    assert args[args.index("--add-dir") + 1] == str(tmp_path)
    assert args[args.index("--permission-mode") + 1] == "acceptEdits"
    assert args[args.index("--disallowedTools") + 1] == "Bash"
    assert "--add-dir" not in claude.build_claude_args("task")
    for read_only in (True, False):
        args = codex.build_codex_args(
            "task", tmp_path, read_only=read_only, skip_git_check=True
        )
        assert "--skip-git-repo-check" in args
        assert "--add-dir" not in args
        assert args[args.index("-s") + 1] == (
            "read-only" if read_only else "workspace-write"
        )
    assert "--skip-git-repo-check" not in codex.build_codex_args("task", tmp_path)


def test_files_and_warning(tmp_path, monkeypatch):
    cwd = tmp_path / "chat"
    cwd.mkdir()
    (cwd / "old.txt").write_text("a")
    (cwd / "keep.txt").write_text("b")
    status = Mock(side_effect=[b"", b"?? changed"])
    monkeypatch.setattr("banjang.lead.git_status", status)

    def invoke(prompt, **options):
        (cwd / "old.txt").write_text("abc")
        (cwd / "images").mkdir()
        (cwd / "images/pic.svg").write_text("<svg/>")
        (cwd / ".hidden").write_text("x")
        (cwd / ".private").mkdir()
        (cwd / ".private/file").touch()
        (tmp_path / "outside").touch()
        (cwd / "link").symlink_to(tmp_path / "outside")
        return AgentResult(AgentStatus.SUCCESS, "답변")

    reply = propose(
        tmp_path, AgentChoice(kind="claude"), MESSAGES, workspace=cwd, invoke=invoke
    )
    assert {item.path: item.size for item in reply.files} == {
        "old.txt": 3,
        "images/pic.svg": 6,
    }
    assert reply.warning and reply.reply.endswith(reply.warning)
    assert (tmp_path / "outside").exists()


def test_file_limit(tmp_path):
    def invoke(prompt, **options):
        for i in range(51):
            (tmp_path / str(i)).touch()
        return AgentResult(AgentStatus.SUCCESS, "답변")

    reply = propose(
        None, AgentChoice(kind="claude"), MESSAGES, workspace=tmp_path, invoke=invoke
    )
    assert len(reply.files) == 50
    assert reply.warning is None


def test_warning_on_failure(tmp_path, monkeypatch):
    monkeypatch.setattr("banjang.lead.git_status", Mock(side_effect=[b"", b"?? x"]))
    with pytest.raises(LeadError, match="변경을 확인해 주세요"):
        propose(
            tmp_path,
            AgentChoice(kind="claude"),
            MESSAGES,
            workspace=tmp_path,
            invoke=Mock(side_effect=OSError()),
        )


def test_ordered_proposal():
    first = {"id": "api", "task": "API 작성"}
    second = dict(TASK, depends_on=["api"])
    data = {"reply": "순서", "tasks": [second, first]}
    parsed = parse_lead_reply(json.dumps(data))
    assert [item.depends_on for item in parsed.tasks] == [["api"], []]
    first["depends_on"] = ["test-1"]
    assert parse_lead_reply(json.dumps(data)).tasks == []
