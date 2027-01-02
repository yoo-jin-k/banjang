from contextlib import closing
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from banjang.adapters import claude, codex
from banjang.adapters.base import AgentResult, AgentStatus
from banjang.git import Worktree, remove_worktree
from banjang.lead import propose
from banjang.server.app import create_app
from banjang.server.models import ChatMessage, ChatRequest, PlanTask, StartRequest
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun, build_steps
from banjang.workflow import AgentChoice, Instruction, Workflow, load_workflow

GUIDE = {"name": "문체", "kind": "guide", "body": "한 문장씩 써 주세요."}


@pytest.mark.parametrize(
    "change",
    [
        {"name": " "},
        {"name": "가" * 41},
        {"name": "가\n"},
        {"body": "\t"},
        {"body": "가\0"},
        {"body": "가" * 6001},
        {"kind": "template"},
    ],
)
def test_invalid_instruction(change):
    with pytest.raises(ValidationError):
        Instruction.model_validate(GUIDE | change)


def test_limits():
    full = GUIDE | {"name": "가" * 40, "body": "나" * 6000}
    agent = {"kind": "claude"}
    for model, args in [
        (Workflow, {"name": "일", "repo": "/tmp", "task": "수정"}),
        (StartRequest, {"repo": "/tmp"}),
        (PlanTask, {"id": "fix", "task": "수정", "agent": agent}),
        (
            ChatRequest,
            {
                "chat_id": "00000000-0000-0000-0000-000000000000",
                "lead": agent,
                "messages": [{"role": "user", "text": "질문"}],
            },
        ),
    ]:
        assert model(**args).instructions == []
        assert len(model(**args, instructions=[full] * 5).instructions) == 5
        for values in ([full] * 5 + [GUIDE], [GUIDE] * 31):
            with pytest.raises(ValidationError):
                model(**args, instructions=values)
        skill = [GUIDE | {"kind": "skill"}]
        assert model(**args, instructions=skill).instructions[0].kind == "skill"


@pytest.mark.parametrize("plan", [False, True])
@pytest.mark.parametrize("from_file", [False, True])
def test_record(tmp_path, flow, plan, from_file):
    repo = str(load_workflow(flow).repo)
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        settings = {"repo": repo, "command": "npm test", "setup": None}
        assert client.post("/api/project-tests", json=settings).status_code == 200
        task = {"task": "수정", "agent": {"kind": "claude"}, "instructions": [GUIDE]}
        body = {"tasks": [dict(task, id="fix")]} if plan else task
        body["repo"] = repo
        if from_file:
            body["workflow_path"] = str(flow)
        result = client.post("/api/plans" if plan else "/api/runs", json=body)
        assert result.status_code == 200
        data = result.json()
        key = data["runs"][0]["run_id"] if plan else data["id"]
        detail = client.get(f"/api/runs/{key}").json()
        assert detail["run"]["task"] == "수정"
        event = next(e for e in detail["events"] if e["type"] == "workflow_loaded")
        assert event["payload"]["workflow"]["instructions"] == (
            [] if from_file else [GUIDE]
        )


def test_prompts(flow, tmp_path, monkeypatch):
    config = load_workflow(flow)
    config.instructions = [Instruction(**GUIDE)]
    tree = Worktree(repo=config.repo, path=tmp_path, branch="test")
    workers, leads = [], []
    for adapter, kind in [(claude, "claude"), (codex, "codex")]:
        invoke = Mock(return_value=AgentResult(AgentStatus.SUCCESS, "답변"))
        monkeypatch.setattr(adapter, "run_agent", invoke)
        choice = AgentChoice(kind=kind)
        build_steps(config.with_agent(choice), tree).implement("할 일")
        workers.append(invoke.call_args.args[0])
        propose(
            None,
            choice,
            [ChatMessage(role="user", text="오늘 질문")],
            workspace=tmp_path,
            instructions=config.instructions,
        )
        leads.append(invoke.call_args.args[0])
    worker, lead = workers[0], leads[0]
    assert worker == workers[1] and lead == leads[1]
    assert (
        worker.index("할 일")
        < worker.index(GUIDE["body"])
        < worker.index("테스트 명령:")
    )
    assert lead.index("JSON 응답 형식과 파일 권한") < lead.index(GUIDE["body"])
    assert lead.index(GUIDE["body"]) < lead.index("사용자: 오늘 질문")


def test_retry_and_resume(flow, tmp_path, monkeypatch):
    config = load_workflow(flow)
    config.instructions = [Instruction(**GUIDE)]
    config.review.kind = "agent"
    workers, reviews = [], []
    fake = claude.run_agent

    def invoke(prompt, cwd, **options):
        if options["read_only"]:
            reviews.append(prompt)
        else:
            workers.append(prompt)
            if len(workers) == 1:
                (cwd / "a").write_text("wrong")
                return AgentResult(AgentStatus.SUCCESS, "첫 시도")
        return fake(prompt, cwd, **options)

    monkeypatch.setattr(claude, "run_agent", invoke)
    with closing(EventStore(tmp_path / "db")) as store:
        job = WorkflowRun.start(store, config)
        try:
            config.instructions.clear()
            assert job.execute().state == RunState.AWAITING_APPROVAL
            assert len(workers) == 2
            job.revise("두 번째 의견")
            resumed = WorkflowRun.open(store, job.run_id)
            assert resumed.execute().state == RunState.AWAITING_APPROVAL
            assert len(workers) == 3 and "두 번째 의견" in workers[-1]
            assert all(p.count(GUIDE["body"]) == 1 for p in workers)
            assert len(reviews) == 2 and all(GUIDE["body"] not in p for p in reviews)
            old = config.model_dump(mode="json", exclude={"instructions"})
            key = store.start_run(
                config.task,
                config.repo,
                worktree={
                    "workflow": old,
                    "path": str(job.worktree.path),
                    "branch": job.worktree.branch,
                },
            )
            assert WorkflowRun.open(store, key).workflow.instructions == []
        finally:
            remove_worktree(job.worktree)


@pytest.mark.parametrize("field", ["templates", "skills"])
def test_catalog_limits(field):
    args = {
        "chat_id": "00000000-0000-0000-0000-000000000000",
        "lead": {"kind": "claude"},
        "messages": [{"role": "user", "text": "질문"}],
    }
    assert getattr(ChatRequest(**args), field) == []
    entry = {"name": "가" * 40, "when": "나" * 200}
    if field == "templates":
        entry["body"] = "다" * 2000
    args[field] = [entry] * 20
    assert len(getattr(ChatRequest(**args), field)) == 20
    args[field] = [entry] * 21
    with pytest.raises(ValidationError):
        ChatRequest(**args)
    for key, value in entry.items():
        for invalid in ("", value + "가"):
            args[field] = [entry | {key: invalid}]
            with pytest.raises(ValidationError):
                ChatRequest(**args)


@pytest.mark.parametrize("skills", [["a", "a"], ["a", "b", "c", "d"]])
def test_plan_skill_limits(skills):
    with pytest.raises(ValidationError):
        PlanTask(id="fix", task="수정", agent={"kind": "claude"}, skills=skills)
