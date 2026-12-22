import json
import selectors
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from threading import Event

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
        assert client.post(url + "/approve").json()["state"] == "succeeded"
        assert client.get(url).json()["events"][-1]["type"] == "worktree_removed"
