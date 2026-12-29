from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from itertools import pairwise
from threading import Barrier, Event, Lock

import pytest
from fastapi.testclient import TestClient

from banjang import billing, scheduler, wiring
from banjang.git import Worktree
from banjang.server.app import create_app, task_result
from banjang.state import RunState
from banjang.store import EventStore
from banjang.workflow import load_workflow

HEADERS = {"Authorization": "Bearer test"}


def plan(flow, *names):
    return {
        "workflow_path": str(flow),
        "tasks": [
            {"id": name, "task": f"작업 {name}", "agent": {"kind": "claude"}}
            for name in names
        ],
    }


@pytest.mark.parametrize("names", [[], list("abcdef"), ["-bad"], ["a", "a"]])
def test_invalid_plan(tmp_path, flow, names):
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    with TestClient(app, headers=HEADERS) as client:
        assert client.post("/api/plans", json=plan(flow, *names)).status_code == 422
        assert client.get("/api/runs").json() == []


@pytest.mark.parametrize("role", ["agent", "reviewer"])
def test_plan_preflight(tmp_path, flow, monkeypatch, role):
    checked = []

    def check(agent, repo):
        checked.append(agent)
        method = "not_logged_in" if agent == "codex" else "subscription"
        return billing.AuthCheck(agent=agent, method=method, detail="테스트")

    monkeypatch.setattr(billing, "check_auth", check)
    body = plan(flow, "a", "b")
    body["tasks"][1][role] = {"kind": "codex"}
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    with TestClient(app) as client:
        assert client.post("/api/plans", json=body).status_code == 401
        denied = {**HEADERS, "Origin": "https://example.com"}
        assert client.post("/api/plans", headers=denied, json=body).status_code == 403
        assert client.post("/api/plans", headers=HEADERS, json=body).status_code == 409
        assert checked == ["claude", "codex"]
        assert client.get("/api/runs", headers=HEADERS).json() == []


def test_plan_branch_fallback(tmp_path, flow):
    body = plan(flow, "file-viewer", "use-gpt", "1bad")
    body["tasks"][0]["branch"] = "bad"
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    with TestClient(app, headers=HEADERS) as client:
        runs = client.post("/api/plans", json=body).json()["runs"]
        branches = {}
        for row in runs:
            events = client.get(f"/api/runs/{row['run_id']}").json()["events"]
            loaded = next(e for e in events if e["type"] == "workflow_loaded")
            branches[row["id"]] = loaded["payload"]["workflow"]["branch"]
    assert branches == {
        "file-viewer": "feature/file_viewer",
        "use-gpt": None,
        "1bad": None,
    }


def assert_stopped(client, key, expected):
    rows = client.get("/api/runs").json()
    assert next(row for row in rows if row["id"] == key)["stopped"] is expected
    assert client.get(f"/api/runs/{key}").json()["run"]["stopped"] is expected


def test_stopped_after_restart(tmp_path):
    db = tmp_path / "db"
    states = [
        "created",
        "implementing",
        "testing",
        "reviewing",
        "awaiting_approval",
        "merging",
        "succeeded",
    ]
    with closing(EventStore(db)) as store:
        keys = {}
        for index, state in enumerate(states):
            key = keys[state] = store.start_run(state, tmp_path)
            advance(store, key, *states[: index + 1])
        store.finish_run(keys["succeeded"], "succeeded")

    with TestClient(create_app(db, "test"), headers=HEADERS) as client:
        for state, key in keys.items():
            assert_stopped(client, key, state not in {"awaiting_approval", "succeeded"})


def test_runs_isolate_invalid_transition(tmp_path):
    db = tmp_path / "db"
    with TestClient(create_app(db, "test"), headers=HEADERS) as client:
        with closing(EventStore(db)) as store:
            valid = store.start_run("멈춘 실행", tmp_path)
            advance(store, valid, "created", "implementing")
            broken = store.start_run("손상된 실행", tmp_path)
            advance(store, broken, "implementing", "testing")

        response = client.get("/api/runs")
        assert response.status_code == 200
        flags = {row["id"]: row["stopped"] for row in response.json()}
        assert flags == {broken: False, valid: True}


def test_interrupted_before_release_and_resume(tmp_path, monkeypatch):
    db = tmp_path / "db"
    with closing(EventStore(db)) as store:
        key = store.start_run("중단", tmp_path)
        advance(store, key, "created", "implementing")
        store.append(key, "worktree_created", {})

    interrupted, resumed, release = Event(), Event(), Event()
    append = EventStore.append

    def pause_after_append(store, key, event_type, payload):
        seq = append(store, key, event_type, payload)
        if event_type == "run_interrupted":
            interrupted.set()
            assert release.wait(5)
        return seq

    def runner(store, key, action, reason):
        if not interrupted.is_set():
            raise RuntimeError
        resumed.set()
        assert release.wait(5)

    monkeypatch.setattr(EventStore, "append", pause_after_append)
    app = create_app(db, "test", runner=runner)
    url = f"/api/runs/{key}/resume"
    with TestClient(app, headers=HEADERS) as client, ThreadPoolExecutor() as pool:
        for signal, expected, status in [
            (interrupted, True, 409),
            (resumed, False, 200),
        ]:
            release.clear()
            request = pool.submit(client.post, url)
            try:
                assert signal.wait(5)
                assert_stopped(client, key, expected)
            finally:
                release.set()
            assert request.result().status_code == status


def test_parallel_plan(tmp_path, flow):
    gate = Barrier(3, timeout=5)
    release = Event()
    lock = Lock()
    seen = {}
    running = peak = 0

    def runner(store, key, action, reason):
        nonlocal running, peak
        task = store.run(key)["task"]
        with lock:
            running += 1
            peak = max(peak, running)
            seen[task] = (key, action)
        try:
            if task in {"작업 a", "작업 b"}:
                gate.wait()
                release.wait(5)
            if task == "작업 a":
                raise RuntimeError("실패")
        finally:
            with lock:
                running -= 1

    app = create_app(tmp_path / "db", "test", runner=runner)
    with TestClient(app, headers=HEADERS) as client:
        response = client.post("/api/plans", json=plan(flow, *"abcde"))
        assert response.status_code == 200
        runs = response.json()["runs"]
        assert [row["id"] for row in runs] == list("abcde")
        assert len({row["run_id"] for row in runs}) == 5
        try:
            gate.wait()
            for row in runs:
                assert_stopped(client, row["run_id"], False)
            url = "/api/runs/" + runs[-1]["run_id"]
            assert client.get(url).json()["state"] == "created"
            assert client.post(url + "/resume").status_code == 409
        finally:
            release.set()
    assert peak == 2
    assert seen == {f"작업 {r['id']}": (r["run_id"], "resume") for r in runs}
    with closing(EventStore(tmp_path / "db")) as store:
        assert store.run(runs[0]["run_id"])["status"] == "failed"


@pytest.mark.parametrize(
    ("state", "outcome"),
    [
        ("awaiting_approval", "succeeded"),
        ("succeeded", "succeeded"),
        ("usage_limited", "usage_limited"),
        ("failed", "failed"),
        ("rejected", "failed"),
        ("created", "failed"),
    ],
)
def test_task_result(state, outcome):
    assert task_result(RunState(state)).outcome.value == outcome


def test_paused_plan_releases_pending_runs(tmp_path, flow, monkeypatch):
    original = scheduler.run_plan
    done = Event()

    async def observe(*args, **kwargs):
        result = await original(*args, **kwargs)
        done.set()
        return result

    def limited(store, key, action, reason):
        for before, after in [
            ("created", "implementing"),
            ("implementing", "usage_limited"),
        ]:
            store.append(key, "state_changed", {"from": before, "to": after})

    monkeypatch.setattr(scheduler, "run_plan", observe)
    app = create_app(tmp_path / "db", "test", runner=limited)
    with TestClient(app, headers=HEADERS) as client:
        response = client.post("/api/plans", json=plan(flow, "a", "b", "c"))
        url = "/api/runs/" + response.json()["runs"][2]["run_id"]
        assert done.wait(5)
        assert client.get(url).json()["state"] == "created"
        assert client.post(url + "/resume").json()["state"] == "usage_limited"


def test_worktree_creation_serialized(tmp_path, flow, monkeypatch):
    workflow = load_workflow(flow)
    ready = Barrier(2, timeout=5)
    first = Event()
    overlap = Event()
    release = Event()
    guard = Lock()
    names = []

    def create(repo, base, *, name, branch):
        with guard:
            names.append(name)
            if len(names) == 1:
                first.set()
            elif not release.is_set():
                overlap.set()
        release.wait(5)
        return Worktree(repo, tmp_path / name, branch)

    def start(index):
        with closing(EventStore(tmp_path / str(index))) as store:
            ready.wait()
            return wiring.WorkflowRun.start(store, workflow)

    monkeypatch.setattr(wiring, "create_worktree", create)
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(start, i) for i in range(2)]
        try:
            assert first.wait(5)
            assert not overlap.wait(0.2)
        finally:
            release.set()
        assert len({job.result().worktree.branch for job in jobs}) == 2


@pytest.mark.parametrize("with_path", [True, False])
def test_chat_plan_record(tmp_path, flow, with_path):
    original = load_workflow(flow)
    body = plan(flow, "fix")
    body["repo"] = str(original.repo)
    body["tasks"][0]["title"] = "입력 검증 추가"
    body["tasks"][0]["branch"] = "fix/input-check"
    body["tasks"][0]["agent"] = {"kind": "codex", "model": "test"}
    if not with_path:
        del body["workflow_path"]
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    with TestClient(app, headers=HEADERS) as client:
        settings = {"repo": body["repo"], "command": "npm test", "setup": "npm ci"}
        assert client.post("/api/project-tests", json=settings).status_code == 200
        response = client.post("/api/plans", json=body)
        assert response.status_code == 200
        settings.update(command=None, setup=None)
        assert client.post("/api/project-tests", json=settings).status_code == 200
        key = response.json()["runs"][0]["run_id"]
        events = client.get(f"/api/runs/{key}").json()["events"]
    loaded = next(e for e in events if e["type"] == "workflow_loaded")
    config = loaded["payload"]["workflow"]
    assert config["repo"] == str(original.repo)
    assert config["task"] == "작업 fix"
    assert config["title"] == "입력 검증 추가"
    assert config["branch"] == "fix/input_check"
    assert config["agent"]["kind"] == "codex"
    assert config["agent"]["model"] == "test"
    if with_path:
        assert config["tests"]["command"] == original.tests.command
        assert config["name"] == original.name
    else:
        assert config["name"] == "대화 작업"
        assert config["tests"] == {
            "command": ["npm", "test"],
            "setup": ["npm", "ci"],
            "timeout_seconds": 600,
            "setup_timeout_seconds": 600,
        }
        assert config["base"] == "HEAD"
        assert config["review"]["kind"] == "none"
        assert config["limits"] == {"max_retries": 2, "run_timeout_seconds": 1800}


def test_chat_requires_git_repo(tmp_path, flow):
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    tasks = plan(flow, "fix")["tasks"]
    with TestClient(app, headers=HEADERS) as client:
        requests = [("/plans", {"tasks": tasks}), ("/runs", {"task": "수정"})]
        for route, body in requests:
            url = "/api" + route
            assert client.post(url, json=body).status_code == 422
            result = client.post(url, json=dict(body, repo=str(tmp_path)))
            assert result.status_code == 422
            message = result.json()["error"]["message"]
            assert message == "작업을 맡기려면 Git 저장소 폴더를 골라 주세요."
        assert client.get("/api/runs").json() == []
        body = {"repo": str(load_workflow(flow).repo), "task": "수정"}
        settings = {"repo": body["repo"], "command": None, "setup": None}
        assert client.post("/api/project-tests", json=settings).status_code == 200
        assert client.post("/api/runs", json=body).status_code == 200


def ordered(flow, **parents):
    body = plan(flow, *parents)
    for item in body["tasks"]:
        item["depends_on"] = parents[item["id"]]
        item["agent"]["model"] = "test"
    return body


@pytest.mark.parametrize(
    "parents",
    [
        {"a": ["a"]},
        {"a": ["b"]},
        {"a": ["b"], "b": ["a"]},
        {"a": ["b", "b"], "b": []},
    ],
)
def test_bad_dependencies(tmp_path, flow, parents):
    with TestClient(create_app(tmp_path / "db", "test"), headers=HEADERS) as client:
        body = ordered(flow, **parents)
        assert client.post("/api/plans", json=body).status_code == 422
        assert client.get("/api/runs").json() == []


def test_plan_rollback(tmp_path, flow, monkeypatch):
    with closing(EventStore(tmp_path / "db")) as store:
        original = store._append

        def interrupt(key, kind, payload):
            if kind == "dependencies_set":
                raise RuntimeError("중단")
            return original(key, kind, payload)

        monkeypatch.setattr(store, "_append", interrupt)
        config = load_workflow(flow).model_dump(mode="json")
        with pytest.raises(RuntimeError, match="중단"):
            store.start_plan({"a": config, "b": config}, {"a": [], "b": ["a"]})
        assert store.unfinished_runs() == []


def advance(store, key, *states):
    for before, after in pairwise(states):
        store.append(key, "state_changed", {"from": before, "to": after})


def wait_for_approval(store, key):
    advance(
        store,
        key,
        "created",
        "implementing",
        "testing",
        "reviewing",
        "awaiting_approval",
    )


@pytest.mark.parametrize("parallel", [False, True])
def test_wait_for_both_merges(tmp_path, flow, parallel):
    from typer.testing import CliRunner

    from banjang.cli import app

    db = tmp_path / "db"
    gate = Barrier(2, timeout=5)
    starts = []
    child = Event()

    def runner(store, key, action, reason):
        if action == "approve":
            advance(store, key, "awaiting_approval", "merging", "succeeded")
            if parallel:
                gate.wait()
        else:
            starts.append(key)
            wait_for_approval(store, key)
            if store.run(key)["task"] == "작업 c":
                child.set()

    def session():
        return TestClient(create_app(db, "test", runner=runner), headers=HEADERS)

    with session() as client:
        body = ordered(flow, c=["a", "b"], a=[], b=[])
        runs = client.post("/api/plans", json=body).json()["runs"]
        assert [r["id"] for r in runs] == ["c", "a", "b"]
        c, a, b = [r["run_id"] for r in runs]
    assert sorted(starts) == sorted([a, b])
    message = "선행 작업이 병합될 때까지 기다려 주세요."
    result = CliRunner().invoke(app, ["resume", c, "--db", str(db)])
    assert result.exit_code == 2
    assert message in result.output
    with session() as client:
        url = f"/api/runs/{c}"
        assert_stopped(client, c, False)
        assert client.get(url).json()["state"] == "created"
        response = client.post(url + "/resume")
        assert response.status_code == 409
        assert response.json()["error"]["message"] == message

        def approve(key):
            return client.post(f"/api/runs/{key}/approve").json()["state"]

        if parallel:
            with ThreadPoolExecutor(max_workers=2) as pool:
                assert list(pool.map(approve, [a, b])) == ["succeeded"] * 2
        else:
            assert approve(a) == "succeeded"
            assert not child.is_set()
            assert client.get(url).json()["state"] == "created"
            assert approve(b) == "succeeded"
        assert child.wait(5)
    assert starts.count(c) == 1


@pytest.mark.parametrize("outcome", ["failed", "rejected", "usage_limited"])
def test_cancel_descendants(tmp_path, flow, outcome):
    db = tmp_path / "db"
    calls = []

    def runner(store, key, action, reason):
        calls.append(key)
        if action == "reject":
            advance(store, key, "awaiting_approval", "rejected")
        elif outcome == "rejected":
            wait_for_approval(store, key)
        else:
            advance(store, key, "created", "implementing", outcome)

    with TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client:
        body = ordered(flow, c=["b"], b=["a"], a=[])
        rows = client.post("/api/plans", json=body).json()["runs"]
        c, b, a = [row["run_id"] for row in rows]
    with TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client:
        if outcome == "rejected":
            response = client.post(f"/api/runs/{a}/reject", json={"reason": "보류"})
            assert response.json()["state"] == outcome
        for key, parent in [(b, "a"), (c, "b")]:
            data = client.get(f"/api/runs/{key}").json()
            assert data["state"] == "failed"
            assert data["run"]["status"] == "failed"
            change = data["events"][-2]["payload"]
            assert change["from"] == "created"
            assert change["reason"].startswith(f"선행 작업 {parent} ")
    assert set(calls) == {a}


@pytest.mark.parametrize("failed", [False, True])
def test_recover_created_without_autostart(tmp_path, flow, failed):
    db = tmp_path / "db"
    config = load_workflow(flow).model_dump(mode="json")
    with closing(EventStore(db)) as store:
        ids = store.start_plan({"a": config, "b": config}, {"a": [], "b": ["a"]})
        if failed:
            advance(store, ids["a"], "created", "failed")
        else:
            wait_for_approval(store, ids["a"])
            advance(store, ids["a"], "awaiting_approval", "merging", "succeeded")
    calls = []

    def runner(store, key, action, reason):
        calls.append(key)
        wait_for_approval(store, key)

    with TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client:
        url = "/api/runs/" + ids["b"]
        assert_stopped(client, ids["b"], not failed)
        assert client.get(url).json()["state"] == ("failed" if failed else "created")
        assert not calls
        if not failed:
            assert client.post(url + "/resume").json()["state"] == "awaiting_approval"
    assert calls == ([] if failed else [ids["b"]])


def test_child_uses_merged_head_after_retry(tmp_path, flow, monkeypatch):
    from banjang.git import git

    db = tmp_path / "db"
    repo = load_workflow(flow).repo
    base = git(repo, "rev-parse", "HEAD").strip()
    flow.write_text(flow.read_text() + f"\nbase: {base}\n")
    seen = []
    original = wiring.create_worktree

    def create(repo, base, **kwargs):
        wt = original(repo, base, **kwargs)
        seen.append((base, (wt.path / "a").read_text()))
        return wt

    monkeypatch.setattr(wiring, "create_worktree", create)
    with TestClient(create_app(db, "test"), headers=HEADERS) as client:
        body = ordered(flow, a=[], b=["a"])
        rows = client.post("/api/plans", json=body).json()["runs"]
        a, b = [row["run_id"] for row in rows]
    assert seen == [(base, "old\n")]
    with closing(EventStore(db)) as store, store.conn:
        store.conn.execute(
            "UPDATE runs SET created_at='2000-01-01T00:00:00Z' WHERE id=?", (b,)
        )
    with TestClient(create_app(db, "test"), headers=HEADERS) as client:
        url = f"/api/runs/{a}/approve"
        (repo / "a").write_text("dirty")
        assert client.post(url).json()["state"] == "awaiting_approval"
        assert client.get(f"/api/runs/{b}").json()["state"] == "created"
        assert len(seen) == 1
        (repo / "a").write_text("old\n")
        assert client.post(url).json()["state"] == "succeeded"
    assert seen == [(base, "old\n"), ("HEAD", "new\n")]
    with closing(EventStore(db)) as store:
        assert wiring.replay(store.events(b)).state == RunState.AWAITING_APPROVAL


def test_parallel_children_share_two_slots(tmp_path, flow):
    db = tmp_path / "db"
    gate = Barrier(3, timeout=5)
    release = Event()
    lock = Lock()
    running = peak = 0
    children = []

    def runner(store, key, action, reason):
        nonlocal running, peak
        if action == "approve":
            advance(store, key, "awaiting_approval", "merging", "succeeded")
        elif store.run(key)["task"] == "작업 a":
            wait_for_approval(store, key)
        else:
            with lock:
                running += 1
                peak = max(peak, running)
                children.append(key)
                first_pair = len(children) <= 2
            try:
                if first_pair:
                    gate.wait()
                    release.wait(5)
                wait_for_approval(store, key)
            finally:
                with lock:
                    running -= 1

    with TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client:
        body = ordered(flow, a=[], b=["a"], c=["a"], d=["a"])
        rows = client.post("/api/plans", json=body).json()["runs"]
    with TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client:
        try:
            url = "/api/runs/" + rows[0]["run_id"]
            assert client.post(url + "/approve").json()["state"] == "succeeded"
            gate.wait()
        finally:
            release.set()
    assert sorted(children) == sorted(row["run_id"] for row in rows[1:])
    assert peak == 2


def test_parallel_revisions_and_dependent(tmp_path, flow):
    path = tmp_path / "db"
    config = load_workflow(flow).model_dump(mode="json")
    with closing(EventStore(path)) as store:
        keys = store.start_plan(
            dict.fromkeys("abcd", config), {"a": [], "b": [], "c": [], "d": ["a"]}
        )
        for name in "abc":
            wiring.WorkflowRun.resume_job(store, keys[name]).execute()

    lock = Lock()
    two, release, child = Event(), Event(), Event()
    running = peak = 0

    def runner(store, key, action, reason):
        nonlocal running, peak
        if key == keys["d"]:
            child.set()
        with lock:
            running += 1
            peak = max(peak, running)
            if running == 2:
                two.set()
        try:
            release.wait(10)
            wiring.WorkflowRun.resume_job(store, key).execute(action, reason)
        finally:
            with lock:
                running -= 1

    app = create_app(path, "test", runner=runner)
    urls = {name: "/api/runs/" + key for name, key in keys.items()}
    with TestClient(app, headers=HEADERS) as client:
        try:
            for name in "abc":
                result = client.post(urls[name] + "/revise", json={"feedback": name})
                assert result.json()["state"] == "implementing"
            assert two.wait(5)
            assert client.get(urls["d"]).json()["state"] == "created"
            assert client.post(urls["d"] + "/resume").status_code == 409
        finally:
            release.set()
    assert peak == 2 and not child.is_set()
    with TestClient(create_app(path, "test", runner=runner), headers=HEADERS) as client:
        assert client.post(urls["a"] + "/approve").json()["state"] == "succeeded"
        assert child.wait(5)
    with closing(EventStore(path)) as store:
        for name in "bcd":
            wiring.WorkflowRun.open(store, keys[name]).execute("reject", "종료")
