import asyncio
import json
import selectors
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from threading import Event

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.testclient import WebSocketDenialResponse
from starlette.websockets import WebSocketDisconnect
from websockets.sync.client import connect

from banjang.server.app import create_app
from banjang.server.models import SCHEMAS, Ready
from banjang.store import EventStore
from banjang.wiring import WorkflowRun
from banjang.workflow import load_workflow


def fake(store, key, action, reason):
    store.append(key, "action", {"action": action, "reason": reason})


@pytest.fixture
def db(tmp_path):
    with closing(EventStore(tmp_path / "db")) as store:
        yield store


@pytest.fixture
def client(tmp_path):
    with TestClient(
        create_app(tmp_path / "db", "test", runner=fake),
        headers={"Authorization": "Bearer test"},
    ) as client:
        yield client


def test_access(tmp_path):
    with TestClient(create_app(tmp_path / "db", "test", runner=fake)) as client:
        for headers in ({}, {"Authorization": "Bearer wrong"}):
            response = client.get("/api/runs", headers=headers)
            assert response.status_code == 401
            assert response.json()["error"]["code"] == "unauthorized"
        headers = {"Authorization": "Bearer test", "Origin": "https://example.com"}
        assert client.get("/api/runs", headers=headers).status_code == 403
        for origin in ("app://banjang", "http://localhost:5173"):
            headers["Origin"] = origin
            response = client.get("/api/runs", headers=headers)
            assert response.status_code == 200
            assert response.headers["access-control-allow-origin"] == origin


def test_runs(client, db, tmp_path):
    key = db.start_run("작업", tmp_path)
    url = f"/api/runs/{key}"
    assert client.get("/api/runs").json()[0]["id"] == key
    data = client.get(url).json()
    assert data["state"] == "created" and data["events"][0]["seq"] == 1
    assert client.get(url + "/diff").status_code == 409
    assert client.post(url + "/approve").status_code == 409
    assert client.post(url + "/resume").status_code == 200
    assert db.events(key)[-1]["payload"]["action"] == "resume"
    assert client.get("/api/runs/missing").status_code == 404
    for body in ({}, {"workflow_path": "missing"}):
        response = client.post("/api/runs", json=body)
        assert (
            response.status_code == 422
            and response.json()["error"]["code"] == "invalid"
        )


@pytest.mark.parametrize("action", ["approve", "reject"])
def test_decision(client, db, flow, action):
    job = WorkflowRun.start(db, load_workflow(flow))
    try:
        job.execute()
        url = f"/api/runs/{job.run_id}"
        assert "+added" in client.get(url + "/diff").json()["diff"]
        body = {"reason": "보류"} if action == "reject" else None
        response = client.post(url + "/" + action, json=body)
        assert response.status_code == 200
        assert db.events(job.run_id)[-1]["payload"] == {
            "action": action,
            "reason": "보류" if body else "",
        }
    finally:
        job.execute("reject", "테스트 종료")


def test_background_lock(tmp_path):
    entered, release = Event(), Event()

    def block(store, key, action, reason):
        entered.set()
        assert release.wait(5)

    workflow = tmp_path / "flow.yaml"
    workflow.write_text("name: example\nrepo: .\ntask: task")
    with TestClient(
        create_app(tmp_path / "db", "test", runner=block),
        headers={"Authorization": "Bearer test"},
    ) as client:
        try:
            response = client.post("/api/runs", json={"workflow_path": str(workflow)})
            key = response.json()["id"]
            assert response.json()["state"] == "created" and entered.wait(2)
            assert client.get("/api/runs").status_code == 200
            conflict = client.post(f"/api/runs/{key}/resume")
            assert conflict.status_code == 409
            assert conflict.json()["error"]["code"] == "conflict"
        finally:
            release.set()


def test_bad_auth(client):
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"type": "auth", "token": "wrong"})
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
        assert exc.value.code == 4401


def test_events(client, db, tmp_path):
    key = db.start_run("작업", tmp_path)
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"type": "auth", "token": "test"})
        ws.send_json({"type": "subscribe", "run_id": None})
        db.append(key, "first", {"n": 1})
        packet = ws.receive_json()
        assert packet["type"] == "event" and packet["run_id"] == key
        assert packet["event"]["seq"] == 2
    db.start_run("다른 작업", tmp_path)
    db.append(key, "second", {"n": 2})
    with client.websocket_connect("/ws") as ws:
        ws.send_json({"type": "auth", "token": "test"})
        ws.send_json({"type": "subscribe", "run_id": key, "after_seq": 2})
        assert ws.receive_json()["event"]["seq"] == 3
        db.append(key, "third", {})
        assert ws.receive_json()["event"]["seq"] == 4


def test_schema():
    directory = Path(__file__).resolve().parents[2] / "protocol" / "schema"
    assert {p.stem for p in directory.glob("*.json")} == {
        model.__name__ for model in SCHEMAS
    }
    for model in SCHEMAS:
        assert (
            json.loads((directory / f"{model.__name__}.json").read_text())
            == model.model_json_schema()
        )


def test_local_server(tmp_path, db):
    key = db.start_run("작업", tmp_path)
    process = subprocess.Popen(
        [
            str(Path(sys.executable).with_name("banjang")),
            "serve",
            "--port",
            "0",
            "--db",
            str(tmp_path / "db"),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            assert selector.select(10)
            ready = Ready.model_validate_json(process.stdout.readline())
        assert len(ready.token) >= 43
        with connect(
            f"ws://127.0.0.1:{ready.port}/ws",
            origin="app://banjang",
            proxy=None,
            open_timeout=5,
            close_timeout=2,
        ) as ws:
            ws.send(json.dumps({"type": "auth", "token": ready.token}))
            ws.send(json.dumps({"type": "subscribe", "run_id": key, "after_seq": 0}))
            assert json.loads(ws.recv(timeout=5))["event"]["seq"] == 1
            db.append(key, "live", {})
            assert json.loads(ws.recv(timeout=5))["event"]["type"] == "live"
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        process.stdout.close()


def test_origin_preflight(client):
    headers = {"Origin": "https://example.com", "Access-Control-Request-Method": "POST"}
    response = client.options("/api/runs", headers=headers)
    assert response.status_code == 403
    with (
        pytest.raises(WebSocketDenialResponse) as denied,
        client.websocket_connect("/ws", headers={"Origin": "https://example.com"}),
    ):
        pytest.fail("허용되지 않은 연결입니다.")
    assert denied.value.status_code == 403
    assert response.json()["error"]["code"] == "forbidden"
    headers["Origin"] = "app://banjang"
    assert client.options("/api/runs", headers=headers).status_code == 200


def test_workflow_in_background(tmp_path, flow):
    from banjang.server.app import run_workflow

    headers = {"Authorization": "Bearer test"}
    with TestClient(
        create_app(tmp_path / "db", "test", runner=run_workflow), headers=headers
    ) as client:
        result = client.post("/api/runs", json={"workflow_path": str(flow)}).json()
        url = "/api/runs/" + result["id"]
    with TestClient(
        create_app(tmp_path / "db", "test", runner=run_workflow), headers=headers
    ) as client:
        assert client.get(url).json()["state"] == "awaiting_approval"
        assert "+added" in client.get(url + "/diff").json()["diff"]
        original = tmp_path / "repo" / "a"
        original.write_text("변경")
        response = client.post(url + "/approve")
        assert response.status_code == 200
        assert response.json() == {"id": result["id"], "state": "awaiting_approval"}
        detail = client.get(url).json()
        assert detail["run"]["finished_at"] is None
        assert detail["events"][-1]["payload"]["from"] == "merging"
        assert "+added" in client.get(url + "/diff").json()["diff"]
        original.write_text("old\n")
        assert client.post(url + "/approve").json()["state"] == "succeeded"
        assert client.get(url).json()["events"][-1]["type"] == "worktree_removed"


@pytest.mark.parametrize(
    "choice,kind,model",
    [
        (None, "claude", "test"),
        ({"kind": "codex"}, "codex", None),
        ({"kind": "codex", "model": "v1"}, "codex", "v1"),
    ],
)
def test_start_choice(client, db, flow, monkeypatch, choice, kind, model):
    from banjang import billing

    calls = []
    authenticated = billing.check_auth

    def check(agent, repo):
        calls.append(agent)
        return authenticated(agent, repo)

    monkeypatch.setattr(billing, "check_auth", check)
    body = {"workflow_path": str(flow)}
    if choice:
        body["agent"] = choice
    response = client.post("/api/runs", json=body)
    assert response.status_code == 200
    assert calls == [kind]
    events = db.events(response.json()["id"])
    loaded = next(e for e in events if e["type"] == "workflow_loaded")
    assert loaded["payload"]["workflow"]["agent"] == {
        "kind": kind,
        "model": model,
        "timeout_seconds": 13,
    }


@pytest.mark.parametrize(
    "agent",
    [
        {},
        {"kind": "other"},
        {"kind": "claude", "model": "-x"},
        {"kind": "codex", "timeout_seconds": 1},
    ],
)
def test_invalid_choice(client, flow, agent):
    body = {"workflow_path": str(flow), "agent": agent}
    assert client.post("/api/runs", json=body).status_code == 422


@pytest.fixture
def chat_body(tmp_path, monkeypatch):
    from banjang import billing

    def authenticated(agent, cwd):
        assert cwd == tmp_path.resolve()
        return billing.AuthCheck(agent=agent, method="subscription", detail="테스트")

    monkeypatch.setattr(billing, "check_auth", authenticated)
    monkeypatch.setattr("banjang.adapters.codex.run_agent", None)
    return {
        "chat_id": "12345678-1234-4321-8123-123456789abc",
        "repo": str(tmp_path),
        "lead": {"kind": "codex"},
        "messages": [{"role": "user", "text": "도와주세요"}],
    }


def test_chat(client, chat_body, monkeypatch):
    from banjang.adapters import codex
    from banjang.adapters.base import AgentResult, AgentStatus
    from banjang.brief import render_brief

    brief = {
        "requirement": "도움말 추가",
        "reason": "사용법 안내",
        "steps": ["예시 작성"],
        "files": ["README.md"],
        "references": ["없음"],
        "forbidden": ["코드 변경"],
        "done": ["실행 예시가 보인다."],
        "test_files": ["없음"],
        "test_cases": ["예시 표시"],
        "docs": ["README.md"],
    }
    task = {"id": "one", "title": "작업", "brief": brief, "depends_on": []}
    data = {"reply": "답변", "tasks": [task]}
    expected = {"id": "one", "title": "작업", "branch": None, "depends_on": []}
    expected["skills"] = []
    expected["task"] = render_brief("작업", brief)[0]
    monkeypatch.setattr(
        codex,
        "run_agent",
        lambda *a, **kw: AgentResult(
            AgentStatus.SUCCESS, json.dumps(data), context_tokens=42, context_window=100
        ),
    )
    workspace = Path(chat_body["repo"]).resolve() / "chats" / chat_body["chat_id"]
    assert client.post("/api/chat", json=chat_body).json() == {
        **data,
        "tasks": [expected],
        "interview": None,
        "context": {"used": 42, "window": 100, "source": "reported"},
        "files": [],
        "workspace": str(workspace),
        "warning": None,
    }
    assert client.get("/api/runs").json() == []
    monkeypatch.setattr(
        codex, "run_agent", lambda *a, **kw: AgentResult(AgentStatus.FAILED, "원문")
    )
    response = client.post("/api/chat", json=chat_body)
    assert response.status_code == 409 and "원문" not in response.text


def test_chat_without_folder(client, chat_body, monkeypatch):
    from banjang import billing
    from banjang.adapters import codex
    from banjang.adapters.base import AgentResult, AgentStatus

    folders = []
    checks = []

    def authenticated(agent):
        checks.append(agent)
        return billing.AuthCheck(agent=agent, method="subscription", detail="테스트")

    def invoke(prompt, *, cwd, read_only, skip_git_check, **kwargs):
        assert cwd.is_dir() and not any(cwd.iterdir())
        assert read_only is False and skip_git_check is True
        assert "작업 폴더가 정해지지 않은 일반 대화입니다." in prompt
        assert "질문에 답하고 tasks는 빈 배열로 두세요." in prompt
        folders.append(cwd)
        if len(folders) == 2:
            raise OSError("실행 실패")
        task = {"id": "one", "title": "작업", "brief": {}, "depends_on": []}
        data = {"reply": "답변", "tasks": [task]}
        return AgentResult(AgentStatus.SUCCESS, json.dumps(data))

    monkeypatch.setattr(billing, "check_auth", authenticated)
    monkeypatch.setattr(codex, "run_agent", invoke)
    del chat_body["repo"]
    response = client.post("/api/chat", json=chat_body)
    assert response.status_code == 200
    assert response.json()["reply"] == "답변"
    assert response.json()["tasks"] == []
    assert folders[0].is_dir()
    assert client.post("/api/chat", json=chat_body).status_code == 409
    assert checks == ["codex", "codex"]
    assert folders[0] == folders[1] and folders[1].is_dir()


@pytest.mark.parametrize("with_folder", [True, False])
def test_chat_access(tmp_path, client, chat_body, monkeypatch, with_folder):
    from banjang import billing

    if not with_folder:
        del chat_body["repo"]

    def denied(agent, cwd=None):
        assert agent == "codex"
        return billing.AuthCheck(agent=agent, method="not_logged_in", detail="로그인")

    monkeypatch.setattr(billing, "check_auth", denied)
    with TestClient(create_app(tmp_path / "other", "test")) as anonymous:
        assert anonymous.post("/api/chat", json=chat_body).status_code == 401
    headers = {"Origin": "https://example.com"}
    response = client.post("/api/chat", json=chat_body, headers=headers)
    assert response.status_code == 403
    assert client.post("/api/chat", json=chat_body).status_code == 409


@pytest.mark.parametrize(
    "messages",
    [
        [],
        [{"role": "assistant", "text": "답변"}],
        [{"role": "user", "text": " "}],
        [{"role": "user", "text": "a" * 8001}],
        [{"role": "user", "text": "a"}] * 41,
        [{"role": "user", "text": "a", "extra": 1}],
    ],
)
def test_chat_invalid(client, chat_body, messages, monkeypatch):
    monkeypatch.setattr("banjang.lead.propose", None)
    chat_body["messages"] = messages
    assert client.post("/api/chat", json=chat_body).status_code == 422


@pytest.mark.parametrize("override", [None, "새 작업"])
def test_start_task(client, db, flow, override):
    body = {"workflow_path": str(flow)}
    if override:
        body["task"] = override
        body["branch"] = "fix/login-timeout"
    key = client.post("/api/runs", json=body).json()["id"]
    expected = override or load_workflow(flow).task
    assert db.run(key)["task"] == expected
    event = next(e for e in db.events(key) if e["type"] == "workflow_loaded")
    assert event["payload"]["workflow"]["task"] == expected
    branch = "fix/login_timeout" if override else None
    assert event["payload"]["workflow"]["branch"] == branch
    for task in ("  ", "a" * 4001):
        assert client.post("/api/runs", json=dict(body, task=task)).status_code == 422


def test_invalid_chat_folder(client, tmp_path, chat_body, monkeypatch):
    monkeypatch.setattr("banjang.lead.propose", None)
    file = tmp_path / "file"
    file.touch()
    for repo in ("", "relative", str(tmp_path / "missing"), str(file)):
        response = client.post("/api/chat", json=dict(chat_body, repo=repo))
        assert response.status_code == 422
        assert "폴더" in response.json()["error"]["message"]


def test_card_repo_mismatch(client, flow, tmp_path):
    body = {"workflow_path": str(flow), "repo": str(tmp_path)}
    tasks = [
        {"id": name, "task": "작업", "agent": {"kind": "claude"}} for name in ("a", "b")
    ]
    requests = [("/api/runs", {"task": "작업"}), ("/api/plans", {"tasks": tasks})]
    for url, extra in requests:
        response = client.post(url, json={**body, **extra})
        assert response.status_code == 422
        message = response.json()["error"]["message"]
        assert message == "순서표의 저장소가 대화 폴더와 다릅니다."
        assert client.get("/api/runs").json() == []


def test_card_repo_alias(client, flow, tmp_path):
    alias = tmp_path / "alias"
    alias.symlink_to(load_workflow(flow).repo, target_is_directory=True)
    body = {"workflow_path": str(flow), "repo": str(alias)}
    assert client.post("/api/runs", json=body).status_code == 200


def test_chat_id_required(client, chat_body):
    uid = chat_body.pop("chat_id")
    assert client.post("/api/chat", json=chat_body).status_code == 422
    for invalid in ("../escape", uid + "/..", uid[:-1], uid + "\n"):
        body = dict(chat_body, chat_id=invalid)
        assert client.post("/api/chat", json=body).status_code == 422


@pytest.mark.parametrize("parent", [True, False])
def test_chat_symlink_escape(client, tmp_path, chat_body, parent):
    folder = tmp_path / "chats"
    if not parent:
        folder.mkdir()
        folder /= chat_body["chat_id"]
    outside = tmp_path / "other"
    outside.mkdir()
    folder.symlink_to(outside, target_is_directory=True)
    assert client.post("/api/chat", json=chat_body).status_code == 409
    assert not list(outside.iterdir())


def test_compact(client, chat_body, monkeypatch):
    from banjang.adapters import codex
    from banjang.adapters.base import AgentResult, AgentStatus

    def summarize(prompt, **kwargs):
        assert kwargs["read_only"] and kwargs["skip_git_check"]
        assert "도와주세요" in prompt
        return AgentResult(AgentStatus.SUCCESS, "가" * 6001, context_tokens=123)

    monkeypatch.setattr(codex, "run_agent", summarize)
    response = client.post("/api/chat/compact", json=chat_body)
    assert response.json() == {
        "summary": "가" * 6000,
        "context": {"used": 123, "window": None, "source": "reported"},
    }
    monkeypatch.setattr(
        codex, "run_agent", lambda *a, **kw: AgentResult(AgentStatus.FAILED, "원문")
    )
    response = client.post("/api/chat/compact", json=chat_body)
    assert response.status_code == 409 and "원문" not in response.text
    assert response.json()["error"]["message"]


def test_revise_reservation_and_validation(tmp_path, flow, db, monkeypatch):
    from banjang import billing

    started, finish = Event(), Event()

    def runner(store, key, action, reason):
        started.set()
        finish.wait(5)
        WorkflowRun.open(store, key).execute(action, reason)

    job = WorkflowRun.start(db, load_workflow(flow))
    key = job.run_id
    url = f"/api/runs/{key}"
    body = {"feedback": "  의견\n"}
    app = create_app(tmp_path / "db", "test", runner=runner)
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        assert client.post(url + "/revise", json=body).status_code == 409
        job.execute()
        before = db.events(key)
        for data in ({"feedback": " \n"}, {"feedback": "가" * 4001}, {**body, "x": 1}):
            assert client.post(url + "/revise", json=data).status_code == 422
        with monkeypatch.context() as patch:
            denied = billing.AuthCheck(
                agent="claude", method="not_logged_in", detail="로그인 필요"
            )
            patch.setattr(billing, "check_auth", lambda *_: denied)
            assert client.post(url + "/revise", json=body).status_code == 409
            assert db.events(key) == before
        try:
            response = client.post(url + "/revise", json=body)
            assert response.json() == {"id": key, "state": "implementing"}
            assert started.wait(5)
            assert client.get(url).json()["state"] == "implementing"
            assert db.events(key)[-1]["payload"]["reason"] == body["feedback"]
            for action in ("revise", "approve", "reject", "resume"):
                data = {"reason": "보류"} if action == "reject" else body
                assert client.post(url + "/" + action, json=data).status_code == 409
        finally:
            finish.set()
    job.execute("reject", "종료")
    with TestClient(app, headers={"Authorization": "Bearer test"}) as client:
        assert client.post(url + "/revise", json=body).status_code == 409


def test_revise_unexpected_error_releases_run(tmp_path, db, flow, monkeypatch):
    def fail(self, feedback):
        raise LookupError("접수 전 오류")

    job = WorkflowRun.start(db, load_workflow(flow))
    job.execute()
    url = f"/api/runs/{job.run_id}"
    monkeypatch.setattr(WorkflowRun, "revise", fail)
    app = create_app(tmp_path / "db", "test", runner=fake)

    async def check():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
            headers={"Authorization": "Bearer test"},
        ) as client:
            with pytest.raises(LookupError, match="접수 전 오류"):
                await client.post(url + "/revise", json={"feedback": "수정"})
            response = await client.post(url + "/reject", json={"reason": "종료"})
            assert response.status_code == 200

    asyncio.run(asyncio.wait_for(check(), timeout=5))
    job.execute("reject", "종료")


def test_revise_marker_conflict_and_release(client, db, flow):
    from banjang.git import git

    job = WorkflowRun.start(db, load_workflow(flow))
    job.execute()
    url = f"/api/runs/{job.run_id}/revise"
    path = job.worktree.path
    name = git(path, "rev-parse", "--git-path", "banjang-test-head").strip()
    marker = path / name
    marker.write_text(git(path, "rev-parse", "HEAD").strip())
    before = db.events(job.run_id)
    response = client.post(url, json={"feedback": "수정"})
    assert response.status_code == 409
    message = "테스트가 남긴 파일을 정리한 뒤 다시 요청해 주세요."
    assert response.json()["error"]["message"] == message
    assert marker.exists() and db.events(job.run_id) == before
    marker.unlink()
    response = client.post(
        url.removesuffix("revise") + "reject", json={"reason": "종료"}
    )
    assert response.status_code == 200
    job.execute("reject", "종료")


def test_start_reviewer_preflight(client, flow, monkeypatch):
    from banjang import billing

    body = {"workflow_path": str(flow), "reviewer": {"kind": "codex", "model": "test"}}
    original = billing.check_auth

    def auth(agent, cwd):
        if agent == "codex":
            return billing.AuthCheck(
                agent=agent, method="not_logged_in", detail="로그인 필요"
            )
        return original(agent, cwd)

    monkeypatch.setattr(billing, "check_auth", auth)
    assert client.post("/api/runs", json=body).status_code == 409
    assert client.get("/api/runs").json() == []
    monkeypatch.setattr(billing, "check_auth", original)
    key = client.post("/api/runs", json=body).json()["id"]
    events = client.get(f"/api/runs/{key}").json()["events"]
    workflow = next(
        e["payload"]["workflow"] for e in events if e["type"] == "workflow_loaded"
    )
    assert workflow["review"] == {"kind": "agent", "agent": body["reviewer"]}


@pytest.mark.parametrize(
    "endpoint, folder, count",
    [("/api/chat", True, 1), ("/api/chat", False, 0), ("/api/chat/compact", True, 0)],
)
def test_chat_catalog(client, chat_body, monkeypatch, endpoint, folder, count):
    from banjang.adapters.base import AgentResult, AgentStatus

    chat_body["templates"] = [
        {"name": "저장 양식", "when": "저장 기능", "body": "저장 위치를 채우세요"}
    ]
    chat_body["skills"] = [{"name": "저장 도우미", "when": "파일 작성"}]
    chat_body["instructions"] = [
        {"kind": "skill", "name": "계획", "body": "단계별 계획 지침"}
    ]
    if not folder:
        del chat_body["repo"]
        from banjang.billing import AuthCheck

        def authenticated(agent):
            return AuthCheck(agent=agent, method="subscription", detail="테스트")

        monkeypatch.setattr("banjang.billing.check_auth", authenticated)

    def invoke(prompt, **kwargs):
        values = (
            "저장 양식",
            "저장 기능",
            "저장 위치를 채우세요",
            "저장 도우미",
            "파일 작성",
        )
        for value in values:
            assert prompt.count(value) == count
        if count:
            priority = prompt.index("JSON 응답 형식과 파일 권한")
            assert priority < prompt.index("저장 양식")
            assert prompt.index("단계별 계획 지침") < prompt.index("저장 도우미")
            assert prompt.index("저장 도우미") < prompt.index("사용자: 도와주세요")
        return AgentResult(AgentStatus.SUCCESS, "답변")

    monkeypatch.setattr("banjang.adapters.codex.run_agent", invoke)
    assert client.post(endpoint, json=chat_body).status_code == 200
