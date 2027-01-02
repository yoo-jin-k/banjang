import json
from unittest.mock import Mock

import pytest

from banjang.adapters import claude, codex
from banjang.adapters.base import AgentResult, AgentStatus
from banjang.billing import BillingMode
from banjang.brief import render_brief
from banjang.lead import LeadError, propose
from banjang.lead_reply import parse_lead_reply
from banjang.server.models import ChatMessage, WorkerSkill
from banjang.workflow import AgentChoice

BRIEF = {
    "requirement": "저장 테스트 추가",
    "reason": "회귀 방지",
    "steps": ["빈 목록을 저장한다."],
    "files": ["test_save.py"],
    "references": ["save.py"],
    "forbidden": ["저장 코드 수정"],
    "done": ["빈 목록이 그대로 복원된다."],
    "test_files": ["test_save.py"],
    "test_cases": ["빈 목록"],
    "docs": ["없음"],
}
TASK = {"id": "test-1", "title": "테스트 추가", "brief": BRIEF, "depends_on": []}
EXPECTED = {
    "id": "test-1",
    "title": "테스트 추가",
    "task": render_brief("테스트 추가", BRIEF)[0],
    "depends_on": [],
    "skills": [],
}
MESSAGES = [ChatMessage(role="user", text="테스트를 작성해 주세요")]


@pytest.mark.parametrize(
    "wrapper", ["{}", "```json\n{}\n```", "설명입니다. {오류} %s 끝"]
)
def test_parse(wrapper):
    data = {"reply": "제안", "tasks": [TASK]}
    summary = wrapper.replace("{}", "%s") % json.dumps(data)
    assert parse_lead_reply(summary).model_dump(exclude_none=True) == {
        "reply": "제안",
        "tasks": [EXPECTED],
    }


@pytest.mark.parametrize(
    "title", [None, 42, [], "", " ", "앞\n뒤", "끝\r", "a\0", "가" * 61]
)
def test_invalid_title_requires_revision(title):
    data = {"reply": "제안", "tasks": [dict(TASK, title=title)]}
    result = parse_lead_reply(json.dumps(data))
    assert result.tasks == [] and "test-1: 제목" in result.reply


def test_task_title():
    data = {"reply": "제안", "tasks": [dict(TASK, title="가" * 60, branch=None)]}
    task = parse_lead_reply(json.dumps(data)).tasks[0]
    assert task.title == task.task.splitlines()[0] == "가" * 60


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
    assert result.tasks[0].model_dump() == dict(EXPECTED, branch=None)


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
    assert "실행 방법과 보고 안내는 엔진이 넣습니다" in prompt
    assert "안내된 테스트 명령으로 확인한다." in EXPECTED["task"]
    example = prompt[prompt.index('{"reply":') :]
    assert parse_lead_reply(example).tasks[0].title == "완료 항목 삭제 기능 추가"


def test_plain_text():
    assert parse_lead_reply("질문").model_dump() == {
        "reply": "질문",
        "interview": None,
        "tasks": [],
    }
    assert parse_lead_reply('{"reply":"질문","tasks":[]}').reply == "질문"


@pytest.mark.parametrize(
    "tasks",
    [
        [dict(TASK, id=str(i)) for i in range(6)],
        ["작업"],
        [dict(TASK, id="Bad")],
        [{"title": "제목", "brief": BRIEF}],
        [TASK, dict(TASK, brief={})],
        [dict(TASK, depends_on=["b"]), dict(TASK, id="b", depends_on=["test-1"])],
        [TASK, TASK],
        [dict(TASK, depends_on=["test-1"])],
        [dict(TASK, depends_on=["missing"])],
        [dict(TASK, depends_on=["a", "a"]), dict(TASK, id="a")],
    ],
)
def test_invalid_tasks(tmp_path, tasks):
    fake = Mock(return_value=response("답변", *tasks))
    result = ask(tmp_path, fake)
    fake.assert_called_once()
    assert result.tasks == []
    expected = "답변\n작업 목록 형식이 올바르지 않아 제외했습니다."
    if isinstance(tasks[0], dict) and tasks[0].get("id") in ("Bad", None):
        expected += "\n1번째 작업: 작업 ID"
    assert result.reply == expected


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
    prompt = fake.call_args.args[0]
    assert "일꾼 수를 지정하지 않으면 스스로 알맞게 나누고 작은 일은 한 명" in prompt
    assert "일꾼 수나 각자 맡을 일을 정하면 그대로" in prompt
    assert "최대 5개" in prompt
    assert "더 많이 요청하면 5개로 묶고 그 사실을 reply에" in prompt
    assert "같은 파일을 함께 고쳐야 하는 등 분담이 어려우면 억지로 나누지" in prompt
    assert "적절한 수를 제안하고 이유를 reply에 짧게" in prompt
    assert '"일꾼"이라고 부르고 reply에 누가 무엇을 맡는지 한 줄씩 쉬운 말로' in prompt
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
    first = {"id": "api", "title": "API 작성", "brief": BRIEF}
    second = dict(TASK, depends_on=["api"])
    data = {"reply": "순서", "tasks": [second, first]}
    parsed = parse_lead_reply(json.dumps(data))
    assert [item.depends_on for item in parsed.tasks] == [["api"], []]
    first["depends_on"] = ["test-1"]
    assert parse_lead_reply(json.dumps(data)).tasks == []


def response(reply, *tasks):
    summary = json.dumps({"reply": reply, "tasks": tasks})
    return AgentResult(AgentStatus.SUCCESS, summary)


def ask(tmp_path, fake):
    return propose(
        tmp_path, AgentChoice(kind="claude"), MESSAGES, workspace=tmp_path, invoke=fake
    )


@pytest.mark.parametrize(
    "brief, problem",
    [
        (dict(BRIEF, done=[], docs=[]), "완료 기준, 문서화"),
        (dict(BRIEF, requirement=" "), "요구사항"),
        (dict(BRIEF, requirement="a" * 4001), "4000자 초과"),
    ],
)
def test_revision(tmp_path, brief, problem):
    first = response("초안", dict(TASK, brief=brief))
    second = response("수정", TASK)
    second.context_tokens = 9999
    fake = Mock(side_effect=[first, second])
    result = ask(tmp_path, fake)
    assert fake.call_count == 2
    original, retry = fake.call_args_list
    assert original.kwargs == retry.kwargs
    assert retry.args[0].startswith(original.args[0])
    assert first.summary in retry.args[0] and problem in retry.args[0]
    assert "전체 JSON" in retry.args[0]
    assert result.context.used == (len(original.args[0]) + 1) // 2
    assert result.reply == "수정"
    assert result.tasks[0].model_dump(exclude_none=True) == EXPECTED


def test_incomplete_revision(tmp_path):
    missing = dict(TASK, id="help", brief=dict(BRIEF, done=[], docs=[]))
    first = response("초안", missing)
    first.context_tokens = 42
    second = response("수정", TASK, missing, dict(TASK, id="next", title=None))
    fake = Mock(side_effect=[first, second])
    result = ask(tmp_path, fake)
    assert fake.call_count == 2 and result.context.used == 42
    assert result.tasks == [] and result.reply.startswith("수정")
    assert "help: 완료 기준, 문서화" in result.reply
    assert "next: 제목" in result.reply
    assert "보충" in result.reply and "다시 요청" in result.reply


@pytest.mark.parametrize(
    "failure", [AgentResult(AgentStatus.FAILED, "오류"), OSError(), ValueError()]
)
def test_revision_failed(tmp_path, failure):
    first = response("초안", {"id": "old", "task": "기존"})
    fake = Mock(side_effect=[first, failure])
    result = ask(tmp_path, fake)
    assert fake.call_count == 2 and result.tasks == []
    assert result.reply.startswith("초안\n작업계획서")
    assert "old: 제목, 요구사항" in result.reply and "다시 요청" in result.reply


def test_revision_question(tmp_path, monkeypatch):
    calls = []
    status = Mock(side_effect=lambda repo: str(len(calls)).encode())
    monkeypatch.setattr("banjang.lead.git_status", status)

    def invoke(prompt, **kwargs):
        calls.append(prompt)
        if len(calls) == 1:
            return response("초안", dict(TASK, brief=None))
        (tmp_path / "question.txt").touch()
        return response("어떤 파일인가요?")

    result = ask(tmp_path, invoke)
    assert len(calls) == 2 and result.tasks == []
    assert result.warning and result.reply == "어떤 파일인가요?\n" + result.warning
    assert [file.path for file in result.files] == ["question.txt"]


def test_general_skips_revision(tmp_path):
    fake = Mock(return_value=response("대화", dict(TASK, brief={})))
    result = propose(
        None, AgentChoice(kind="claude"), MESSAGES, workspace=tmp_path, invoke=fake
    )
    fake.assert_called_once()
    assert result.reply == "대화" and result.tasks == []


INTERVIEW = {"understood": "저장", "todo": [], "questions": [], "assumptions": []}
QUESTION = {"text": "어디에 저장할까요?", "suggestion": "현재 폴더"}
SKILLS = [WorkerSkill(name=name, when="저장") for name in "abcd"]


def interview_response(interview, task=TASK):
    data = {"reply": "제안", "interview": interview, "tasks": [task]}
    return AgentResult(AgentStatus.SUCCESS, json.dumps(data))


@pytest.mark.parametrize(
    "change",
    [
        {"understood": ""},
        {"understood": "가" * 1001},
        {"todo": [""]},
        {"todo": ["가" * 501]},
        {"todo": ["가"] * 11},
        {"assumptions": ["가"] * 9},
        {"assumptions": [42]},
        {"questions": [QUESTION] * 4},
        {"questions": [QUESTION, {"text": "어디에?"}]},
        {"questions": [QUESTION | {"suggestion": "가" * 501}]},
    ],
)
def test_invalid_interview_keeps_plan(change):
    proposal = parse_lead_reply(interview_response(INTERVIEW | change).summary)
    assert proposal.interview is None
    assert proposal.reply == "제안" and proposal.tasks[0].id == TASK["id"]


@pytest.mark.parametrize("interview", [None, INTERVIEW])
def test_optional_interview(interview):
    proposal = parse_lead_reply(interview_response(interview).summary)
    assert proposal.model_dump()["interview"] == interview
    assert proposal.tasks[0].id == TASK["id"]


def test_questions_precede_revision(tmp_path):
    item = "가" * 500
    interview = {
        "understood": item * 2,
        "todo": [item] * 10,
        "questions": [{"text": item, "suggestion": item}] * 3,
        "assumptions": [item] * 8,
    }
    fake = Mock(return_value=interview_response(interview, TASK | {"brief": {}}))
    result = ask(tmp_path, fake)
    fake.assert_called_once()
    assert result.interview.model_dump() == interview
    assert result.tasks == [] and result.reply == "제안"


@pytest.mark.parametrize(
    "raw, expected",
    [
        (["b", "a"], ["b", "a"]),
        (["x", "a", "a", {}, "b", "c", "d"], ["a", "b", "c"]),
        ("a", []),
        (None, []),
        ({"name": "a"}, []),
    ],
)
def test_worker_skills(tmp_path, raw, expected):
    fake = Mock(return_value=response("제안", TASK | {"skills": raw}))
    result = propose(
        tmp_path,
        AgentChoice(kind="claude"),
        MESSAGES,
        workspace=tmp_path,
        invoke=fake,
        skills=SKILLS,
    )
    fake.assert_called_once()
    assert result.tasks[0].skills == expected


@pytest.mark.parametrize("complete", [True, False])
def test_revision_keeps_interview_and_skills(tmp_path, complete):
    incomplete = TASK | {"brief": {}, "skills": ["x", "b"]}
    first = interview_response(INTERVIEW, incomplete)
    second = response("보충", TASK if complete else incomplete)
    fake = Mock(side_effect=[first, second])
    result = propose(
        tmp_path,
        AgentChoice(kind="claude"),
        MESSAGES,
        workspace=tmp_path,
        invoke=fake,
        skills=SKILLS,
    )
    assert fake.call_count == 2
    assert result.interview.model_dump() == INTERVIEW
    if complete:
        assert result.tasks[0].skills == ["b"]
    else:
        assert result.tasks == [] and "다시 요청" in result.reply
