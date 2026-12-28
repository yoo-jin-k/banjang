import asyncio
import os
import signal
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, closing, suppress
from pathlib import Path
from threading import Event, Semaphore

import httpx
import pytest
from fastapi.testclient import TestClient

from banjang import billing
from banjang.adapters import claude
from banjang.git import remove_worktree
from banjang.replay import replay
from banjang.server import main
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun
from banjang.workflow import load_workflow

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX 프로세스 그룹 필요")

WAIT = """
import signal
from pathlib import Path
Path("ready").touch()
signal.pause()
"""


def serve_run(db, key, stage, ready):
    def authenticated(agent, cwd=None):
        return billing.AuthCheck(agent=agent, method="subscription", detail="테스트")

    def agent_args(prompt, model=None, **kwargs):
        script = "from pathlib import Path\nPath('a').write_text('new')\n"
        if stage == "reviewing" and kwargs.get("read_only"):
            script = WAIT
        elif stage in {"implementing", "revising"}:
            script += WAIT
        else:
            script += """print('{"result":"완료"}')"""
        return [sys.executable, "-c", script]

    billing.check_auth = authenticated
    claude.find_tool = lambda name, env: sys.executable
    claude.build_claude_args = agent_args
    create_app = main.create_app

    def with_resume(path, token):
        app = create_app(path, token)
        lifespan = app.router.lifespan_context

        async def resume():
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://localhost"
            ) as client:
                revising = stage == "revising"
                action = "revise" if revising else "resume"
                response = await client.post(
                    f"/api/runs/{key}/{action}",
                    json={"feedback": "추가 요청"} if revising else None,
                    headers={"Authorization": f"Bearer {token}"},
                )
                # 준비 후 프로세스 그룹을 종료하면 재개 요청도 중단될 수 있습니다.
                if response.status_code == 409 and ready.exists():
                    return
                response.raise_for_status()

        @asynccontextmanager
        async def run_on_startup(app):
            async with lifespan(app):
                task = asyncio.create_task(resume())
                try:
                    yield
                finally:
                    await task

        app.router.lifespan_context = run_on_startup
        return app

    main.create_app = with_resume
    main.serve(db)


def stop_during_step(tmp_path, flow, stage, request, *, revising=False):
    db = tmp_path / "db"
    workflow = load_workflow(flow)
    if stage is RunState.REVIEWING:
        workflow.review.kind = "agent"
    if stage is RunState.TESTING:
        workflow.limits.max_retries = 0
        workflow.tests.command = [sys.executable, "-c", WAIT]
    with closing(EventStore(db)) as store:
        job = WorkflowRun.start(store, workflow)
        request.addfinalizer(lambda: remove_worktree(job.worktree))
        if revising:
            assert job.execute().state is RunState.AWAITING_APPROVAL

    folder = job.worktree.path
    ready = folder / "ready"
    mode = "revising" if revising else stage.value
    server = subprocess.Popen(
        [sys.executable, __file__, str(db), job.run_id, mode, str(ready)],
        start_new_session=True,
        stdout=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 5
        while not ready.exists():
            if server.poll() is not None or time.monotonic() >= deadline:
                with closing(EventStore(db)) as store:
                    events = store.events(job.run_id)
                last = "없음"
                if events:
                    event = events[-1]
                    last = f"{event['type']} {str(event['payload'])[:200]}"
                pytest.fail(
                    f"{stage.value} 단계 준비 실패: {server.returncode=}, "
                    f"마지막 이벤트: {last}"
                )
            time.sleep(0.01)
        sig = signal.SIGINT if stage is RunState.REVIEWING else signal.SIGTERM
        os.killpg(server.pid, sig)
        server.wait(timeout=2.5)
    finally:
        with suppress(ProcessLookupError):
            os.killpg(server.pid, signal.SIGKILL)
        server.wait(timeout=2)

    with closing(EventStore(db)) as store:
        return folder, store.events(job.run_id)


def test_stop_during_implementation(tmp_path, flow, request):
    folder, events = stop_during_step(tmp_path, flow, RunState.IMPLEMENTING, request)
    snap = replay(events)
    assert snap.state is RunState.IMPLEMENTING
    assert snap.attempt == 1
    assert not any(event["type"] == "step_finished" for event in events)
    assert folder.is_dir()
    assert (folder / "a").read_text() == "new"


def test_stop_during_last_test_attempt(tmp_path, flow, request):
    folder, events = stop_during_step(tmp_path, flow, RunState.TESTING, request)
    snap = replay(events)
    assert snap.state is RunState.TESTING
    assert snap.max_retries == 0
    assert not any(
        event["type"] == "step_finished" and event["payload"]["step"] == "testing"
        for event in events
    )
    assert folder.is_dir()


def test_stop_during_review(tmp_path, flow, request):
    folder, events = stop_during_step(tmp_path, flow, RunState.REVIEWING, request)
    assert replay(events).state is RunState.REVIEWING
    assert not any(
        e["type"] == "step_finished" and e["payload"]["step"] == "reviewing"
        for e in events
    )
    assert folder.is_dir()


def test_stop_and_resume_revision(tmp_path, flow, request):
    folder, events = stop_during_step(
        tmp_path, flow, RunState.IMPLEMENTING, request, revising=True
    )
    snap = replay(events)
    assert snap.state is RunState.IMPLEMENTING
    assert snap.revising and snap.revisions == ("추가 요청",)
    assert snap.attempt == 2
    assert (folder / "a").read_text() == "new"
    assert (folder / "b").read_text() == "added\n"
    assert not any(e["type"] == "run_resumed" for e in events)
    assert not any(
        e["type"] == "step_finished" and e["payload"]["attempt"] == snap.attempt
        for e in events
    )
    with closing(EventStore(tmp_path / "db")) as store:
        (run,) = store.unfinished_runs()
        job = WorkflowRun.resume_job(store, run["id"])
        result = job.execute()
        assert result.state is RunState.AWAITING_APPROVAL
        assert result.attempt == snap.attempt
        assert result.revisions == snap.revisions


def test_stop_while_waiting_for_slot(tmp_path, flow, monkeypatch):
    db = tmp_path / "db"
    config = load_workflow(flow).model_dump(mode="json")
    with closing(EventStore(db)) as store:
        keys = store.start_plan(
            {"parent": config, "child": config}, {"parent": [], "child": ["parent"]}
        )

    waiting = Event()

    class BusySlots(Semaphore):
        def acquire(self, blocking=True, timeout=None):
            waiting.set()
            return super().acquire(blocking, timeout)

    slots = BusySlots(0)
    monkeypatch.setattr("banjang.server.app.Semaphore", lambda count: slots)
    started = []

    def runner(store, key, action, reason):
        started.append(key)
        raise RuntimeError

    app = main.create_app(db, "test", runner=runner)
    with (
        TestClient(app, headers={"Authorization": "Bearer test"}) as client,
        ThreadPoolExecutor(max_workers=1) as pool,
    ):
        response = pool.submit(client.post, f"/api/runs/{keys['parent']}/resume")
        try:
            assert waiting.wait(2)
            app.state.stopping = True
        finally:
            slots.release()
        assert response.result(timeout=2).json()["state"] == "created"
    assert not started
    with closing(EventStore(db)) as store:
        for key in keys.values():
            assert replay(store.events(key)).state is RunState.CREATED
            assert store.run(key)["finished_at"] is None


if __name__ == "__main__":
    serve_run(Path(sys.argv[1]), sys.argv[2], sys.argv[3], Path(sys.argv[4]))
