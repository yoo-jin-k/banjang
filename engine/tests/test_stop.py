import os
import signal
import subprocess
import sys
import time
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import closing, suppress
from threading import Event, Semaphore

import pytest
from fastapi.testclient import TestClient

from banjang.adapters import claude
from banjang.git import remove_worktree
from banjang.replay import replay
from banjang.runner import run_command
from banjang.server.app import create_app
from banjang.store import EventStore
from banjang.wiring import WorkflowRun
from banjang.workflow import load_workflow

HEADERS = {"Authorization": "Bearer test"}
WAIT_ONCE = """
from pathlib import Path
import time
if not Path("ready").exists():
    Path("ready").touch()
    time.sleep(6)
"""


def until(condition):
    end = time.monotonic() + 4
    while not condition():
        assert time.monotonic() < end
        time.sleep(0.01)


@pytest.mark.parametrize("cancel", [True, False])
def test_tree(tmp_path, cancel):
    script = """
import os, signal, subprocess, sys, time
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
depth = int(sys.argv[1])
Path(str(depth)).write_text(str(os.getpid()))
if depth:
    subprocess.Popen([sys.executable, __file__, str(depth - 1)])
else:
    print("ready", flush=True)
    Path("ready").touch()
time.sleep(8)
"""
    tree = tmp_path / "tree.py"
    tree.write_text(script)

    def check_running():
        if cancel and (tmp_path / "ready").exists():
            raise InterruptedError

    def alive(pid):
        result = subprocess.run(
            ["ps", "-p", str(pid), "-o", "stat="],
            capture_output=True,
            text=True,
            check=False,
        )
        return result.returncode == 0 and not result.stdout.strip().startswith("Z")

    try:
        result = run_command(
            [sys.executable, str(tree), "2"],
            tmp_path,
            timeout=4 if cancel else 1.5,
            check_running=check_running,
        )
        assert result.error == ("중단" if cancel else "시간 초과: 1.5초")
        assert result.stdout == "ready\n"
        for depth in range(3):
            pid = int((tmp_path / str(depth)).read_text())
            until(lambda pid=pid: not alive(pid))
    finally:
        for depth in range(3):
            with suppress(FileNotFoundError, ProcessLookupError, ValueError):
                pid = int((tmp_path / str(depth)).read_text())
                command = subprocess.run(
                    ["ps", "-ww", "-p", str(pid), "-o", "args="],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                if str(tree) in command.stdout and os.getpgid(pid) == os.getpgrp():
                    os.kill(pid, signal.SIGKILL)


@pytest.mark.parametrize("check", [None, lambda: None])
def test_output(tmp_path, check):
    script = """
import sys, time
for i in range(3):
    sys.stdout.write("a" * 300000)
    sys.stderr.write("b" * 300000)
    time.sleep(0.06)
"""
    result = run_command([sys.executable, "-c", script], tmp_path, check_running=check)
    assert result.ok
    assert result.stdout == "a" * 900000
    assert result.stderr == "b" * 900000


@pytest.mark.parametrize("stage", ["implementing", "testing", "reviewing", "revise"])
def test_stop_resume(tmp_path, flow, request, monkeypatch, stage):
    db = tmp_path / "db"
    workflow = load_workflow(flow)
    workflow.review.kind = "agent"
    if stage == "testing":
        workflow.tests.command = [sys.executable, "-c", WAIT_ONCE]
    with closing(EventStore(db)) as store:
        job = WorkflowRun.start(store, workflow)
        request.addfinalizer(lambda: remove_worktree(job.worktree))
        if stage == "revise":
            assert job.execute().state.value == "awaiting_approval"
        original = claude.run_agent
        prompts = []

        def agent(prompt, cwd, **options):
            prompts.append(prompt)
            result = original(prompt, cwd, **options)
            if stage != "testing" and options["read_only"] == (stage == "reviewing"):
                run_command(
                    [sys.executable, "-c", WAIT_ONCE],
                    cwd,
                    check_running=options["check_running"],
                )
            return result

        monkeypatch.setattr(claude, "run_agent", agent)
        url = f"/api/runs/{job.run_id}"
        folder = job.worktree.path
        with (
            TestClient(create_app(db, "test"), headers=HEADERS) as client,
            ThreadPoolExecutor() as pool,
        ):
            if stage == "revise":
                pending = pool.submit(
                    client.post, url + "/revise", json={"feedback": "추가 요청"}
                )
            else:
                pending = pool.submit(client.post, url + "/resume")
            until((folder / "ready").exists)
            before = replay(store.events(job.run_id))
            expected = "implementing" if stage == "revise" else stage
            assert before.state.value == expected
            assert client.post(url + "/stop").json()["state"] == expected
            assert pending.result(timeout=2).status_code == 200
            assert client.get(url).json()["run"]["stopped"]
            events = store.events(job.run_id)
            assert replay(events) == before
            assert events[-1]["type"] == "run_interrupted"
            assert events[-1]["payload"]["reason"] == "사용자가 멈췄습니다."
            assert (folder / "a").read_text() == "new\n"
            assert client.post(url + "/stop").status_code == 409
            prompts.clear()
            assert client.post(url + "/resume").json()["state"] == "awaiting_approval"
            after = replay(store.events(job.run_id))
            assert after.attempt == before.attempt
            assert after.revisions == before.revisions
            if stage == "revise":
                assert "추가 요청" in prompts[0]
            assert client.post(url + "/stop").status_code == 409


def test_waiting_revision(tmp_path, flow, monkeypatch, request):
    db = tmp_path / "db"
    config = load_workflow(flow).model_dump(mode="json")
    waiting = Event()

    class Busy(Semaphore):
        def acquire(self, blocking=True, timeout=None):
            waiting.set()
            return super().acquire(blocking, timeout)

    slots = Busy(0)
    monkeypatch.setattr("banjang.server.app.Semaphore", lambda count: slots)
    with closing(EventStore(db)) as store:
        keys = store.start_plan(
            {"one": config, "two": config}, {"one": [], "two": ["one"]}
        )
        job = WorkflowRun.resume_job(store, keys["one"])
        request.addfinalizer(lambda: remove_worktree(job.worktree))
        assert job.execute().state.value == "awaiting_approval"
        url = f"/api/runs/{job.run_id}"
        with TestClient(create_app(db, "test"), headers=HEADERS) as client:
            response = client.post(url + "/revise", json={"feedback": "추가 요청"})
            assert response.status_code == 200 and waiting.wait(2)
            assert client.post(url + "/stop").json()["state"] == "implementing"
            assert not slots.acquire(False)
            assert replay(store.events(keys["two"])).state.value == "created"
            assert replay(store.events(job.run_id)).revising
            waiting.clear()
            with ThreadPoolExecutor() as pool:
                resume = pool.submit(client.post, url + "/resume")
                try:
                    assert waiting.wait(2)
                    assert client.post(url + "/stop").status_code == 200
                    assert resume.result(timeout=2).json()["state"] == "implementing"
                    assert not slots.acquire(False)
                finally:
                    slots.release()
            assert client.post(url + "/resume").json()["state"] == "awaiting_approval"
            assert slots.acquire(False) and not slots.acquire(False)


def advance(store, key, states):
    previous = replay(store.events(key)).state.value
    for state in states.split():
        store.append(key, "state_changed", {"from": previous, "to": state})
        previous = state


@pytest.mark.parametrize("finish", [False, True])
def test_overlapping_stops(tmp_path, monkeypatch, finish):
    db = tmp_path / "db"
    ready, both = Event(), Event()
    other_ready, release = Event(), Event()
    with closing(EventStore(db)) as store:
        key = store.start_run("작업", tmp_path)
        other = store.start_run("다른 작업", tmp_path)

    class Observed(Future):
        listeners = 0

        def add_done_callback(self, fn):
            super().add_done_callback(fn)
            self.listeners += 1
            if self.listeners == 2:
                both.set()

    monkeypatch.setattr("banjang.server.app.Future", Observed)

    def runner(store, current, action, reason):
        advance(store, current, "implementing testing reviewing")
        if current == other:
            other_ready.set()
            assert release.wait(5)
            advance(store, current, "awaiting_approval")
            return
        ready.set()
        assert both.wait(4)
        if finish:
            advance(store, current, "awaiting_approval")
        raise InterruptedError

    url = f"/api/runs/{key}"
    with (
        TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client,
        ThreadPoolExecutor() as pool,
    ):
        assert client.post("/api/runs/unknown/stop").status_code == 404
        assert client.post(url + "/stop").status_code == 409
        second = pool.submit(client.post, f"/api/runs/{other}/resume")
        first = pool.submit(client.post, url + "/resume")
        try:
            assert ready.wait(2) and other_ready.wait(2)
            stops = [pool.submit(client.post, url + "/stop") for _ in range(2)]
            expected = "awaiting_approval" if finish else "reviewing"
            for response in [first, *stops]:
                assert response.result(timeout=5).json()["state"] == expected
            assert not second.done()
        finally:
            release.set()
        assert second.result().json()["state"] == "awaiting_approval"
        with closing(EventStore(db)) as store:
            events = store.events(key)
            assert sum(e["type"] == "run_interrupted" for e in events) == int(
                not finish
            )
            if finish:
                advance(store, key, "merging")
                response = client.post(url + "/stop")
                assert response.status_code == 409
                assert "원본에 합치는 중에는 멈출 수 없습니다." in response.text
                advance(store, key, "succeeded")
                store.finish_run(key, "succeeded")
                assert client.post(url + "/stop").status_code == 409


def test_stop_timeout_keeps_request(tmp_path, monkeypatch):
    monkeypatch.setattr("banjang.server.app.STOP_TIMEOUT_SECONDS", 0.3)
    ready, release = Event(), Event()
    db = tmp_path / "db"

    def runner(store, key, action, reason):
        advance(store, key, "implementing")
        ready.set()
        assert release.wait(4)
        raise InterruptedError

    with (
        closing(EventStore(db)) as store,
        TestClient(create_app(db, "test", runner=runner), headers=HEADERS) as client,
        ThreadPoolExecutor() as pool,
    ):
        key = store.start_run("작업", tmp_path)
        url = f"/api/runs/{key}"
        response = pool.submit(client.post, url + "/resume")
        try:
            assert ready.wait(2)
            assert client.post(url + "/stop").status_code == 409
            assert not response.done()
        finally:
            release.set()
        assert response.result(timeout=2).status_code == 200
        assert store.events(key)[-1]["payload"]["reason"] == "사용자가 멈췄습니다."
