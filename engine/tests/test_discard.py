from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event

import pytest
from fastapi.testclient import TestClient

from banjang import billing, wiring
from banjang.git import git, remove_worktree
from banjang.replay import replay
from banjang.server.app import create_app
from banjang.store import EventStore
from banjang.wiring import WorkflowRun
from banjang.workflow import load_workflow

HEADERS = {"Authorization": "Bearer test"}
CLEANUP_ERROR = "작업 폴더를 정리하지 못했습니다. 잠시 후 다시 시도해 주세요."


@pytest.fixture
def store(tmp_path):
    with closing(EventStore(tmp_path / "db")) as records:
        yield records


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path / "db", "test"), headers=HEADERS) as api:
        yield api


@pytest.fixture
def job(store, flow):
    run = WorkflowRun.start(store, load_workflow(flow))
    try:
        yield run
    finally:
        remove_worktree(run.worktree)


def advance(store, key, states):
    previous = replay(store.events(key)).state.value
    for state in states.split():
        payload = {"from": previous, "to": state, "reason": "추가 요청"}
        store.append(key, "state_changed", payload)
        previous = state


def original(repo):
    return (
        git(repo, "branch", "--show-current"),
        git(repo, "rev-parse", "HEAD"),
        git(repo, "status", "--porcelain"),
    )


@pytest.mark.parametrize(
    "states",
    [
        "implementing",
        "implementing testing",
        "implementing testing reviewing",
        "implementing testing reviewing awaiting_approval implementing",
    ],
)
def test_discard(store, client, job, states, monkeypatch):
    key, wt = job.run_id, job.worktree
    before = original(wt.repo)
    (wt.path / "a").write_text("작업 중")
    advance(store, key, states)
    store.append(key, "run_interrupted", {"reason": "사용자가 멈췄습니다."})
    with store.conn:
        store.conn.execute(
            "UPDATE events SET created_at = ? WHERE run_id = ?",
            ("2000-01-01T00:00:00+00:00", key),
        )
    events = store.events(key)
    monkeypatch.setattr(billing, "check_auth", lambda *_: pytest.fail("로그인 확인"))
    response = client.post(f"/api/runs/{key}/discard")
    assert response.status_code == 200
    assert response.json()["state"] == "rejected"
    assert store.run(key)["status"] == "rejected"
    assert not wt.path.exists()
    assert not git(wt.repo, "branch", "--list", wt.branch)
    assert original(wt.repo) == before
    after = store.events(key)
    assert after[: len(events)] == events
    assert [(e["type"], e["payload"]) for e in after[len(events) :]] == [
        (
            "state_changed",
            {
                "from": states.split()[-1],
                "to": "rejected",
                "reason": "멈춘 작업을 버렸습니다.",
                **({"review": "unfinished"} if states.endswith("reviewing") else {}),
            },
        ),
        ("worktree_removed", {"branch": wt.branch}),
        ("run_finished", {"status": "rejected"}),
    ]


def test_before_start_and_dependents(store, client, flow):
    config = load_workflow(flow).model_dump(mode="json")
    keys = store.start_plan({"a": config, "b": config}, {"a": [], "b": ["a"]})
    parent, child = keys["a"], keys["b"]
    assert client.post(f"/api/runs/{child}/discard").status_code == 409
    before = len(store.events(parent))
    assert client.post(f"/api/runs/{parent}/discard").json()["state"] == "rejected"
    assert [e["type"] for e in store.events(parent)[before:]] == [
        "state_changed",
        "run_finished",
    ]
    assert store.run(child)["status"] == "failed"
    assert "거절로" in store.events(child)[-2]["payload"]["reason"]


def test_already_removed(store, client, job):
    advance(store, job.run_id, "implementing")
    remove_worktree(job.worktree)
    assert client.post(f"/api/runs/{job.run_id}/discard").status_code == 200
    assert store.events(job.run_id)[-2]["type"] == "worktree_removed"


def test_wrong_branch(store, client, job):
    key, wt = job.run_id, job.worktree
    advance(store, key, "implementing")
    before = store.events(key)
    git(wt.path, "switch", "-c", "other")
    try:
        response = client.post(f"/api/runs/{key}/discard")
        assert response.status_code == 409
        assert response.json()["error"]["message"] == CLEANUP_ERROR
        assert store.events(key) == before
        assert wt.path.is_dir()
    finally:
        git(wt.path, "switch", wt.branch)


def test_retry_revision(store, client, job, monkeypatch):
    key = job.run_id
    advance(store, key, "implementing testing reviewing awaiting_approval implementing")
    before = store.events(key)
    assert replay(before).revising

    def fail(wt):
        raise OSError(str(wt.path))

    url = f"/api/runs/{key}"
    with monkeypatch.context() as patch:
        patch.setattr(wiring, "remove_worktree", fail)
        response = client.post(url + "/discard")
    assert response.status_code == 409
    assert response.json()["error"]["message"] == CLEANUP_ERROR
    assert store.events(key) == before
    assert client.get(url).json()["run"]["stopped"]
    assert client.post(url + "/discard").json()["state"] == "rejected"


def test_invalid_states(store, client, job):
    assert client.post("/api/runs/unknown/discard").status_code == 404
    key = job.run_id
    url = f"/api/runs/{key}/discard"
    advance(store, key, "implementing testing reviewing awaiting_approval")
    response = client.post(url)
    assert response.status_code == 409
    assert response.json()["error"]["message"] == "멈춘 작업만 버릴 수 있습니다."
    advance(store, key, "merging")
    response = client.post(url)
    assert response.status_code == 409
    assert "원본에 합치던 작업은 버릴 수 없습니다." in response.text
    advance(store, key, "succeeded")
    store.finish_run(key, "succeeded")
    assert client.post(url).status_code == 409
    assert job.worktree.path.exists()


@pytest.mark.parametrize("first", ["resume", "discard"])
def test_exclusive_reservation(tmp_path, store, job, monkeypatch, first):
    ready, release = Event(), Event()
    advance(store, job.run_id, "implementing")

    def wait():
        ready.set()
        assert release.wait(5)

    def runner(records, key, action, reason):
        wait()
        advance(records, key, "testing reviewing awaiting_approval")

    def remove(wt):
        wait()
        remove_worktree(wt)

    monkeypatch.setattr(wiring, "remove_worktree", remove)
    app = create_app(tmp_path / "db", "test", runner=runner)
    url = f"/api/runs/{job.run_id}/"
    with TestClient(app, headers=HEADERS) as api, ThreadPoolExecutor() as pool:
        pending = pool.submit(api.post, url + first)
        try:
            assert ready.wait(3)
            if first == "discard":
                assert api.get(url.rstrip("/")).json()["run"]["stopped"]
                assert api.post(url + "stop").status_code == 409
            for action in ("discard", "resume"):
                response = api.post(url + action)
                assert response.status_code == 409
                assert "이미 실행 중입니다." in response.text
        finally:
            release.set()
        assert pending.result(timeout=3).status_code == 200
