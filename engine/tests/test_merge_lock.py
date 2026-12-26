import fcntl
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event

import pytest

from banjang import wiring
from banjang.git import git, remove_worktree
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun
from banjang.workflow import load_workflow


@pytest.fixture
def approvals(flow, tmp_path):
    db = tmp_path / "approvals.db"
    runs = []

    def prepare(repo=None):
        workflow = load_workflow(flow)
        if repo:
            workflow.repo = repo
        with closing(EventStore(db)) as store:
            job = WorkflowRun.start(store, workflow)
            runs.append(job.worktree)
            (job.worktree.path / job.run_id).touch()
            assert job.execute().state is RunState.AWAITING_APPROVAL

        def approve():
            with closing(EventStore(db)) as store:
                return WorkflowRun.open(store, job.run_id).execute("approve").state

        return job.worktree, approve

    try:
        yield prepare
    finally:
        for wt in reversed(runs):
            if wt.path.exists():
                remove_worktree(wt)


@pytest.fixture
def contended(monkeypatch):
    blocked = Event()
    flock = fcntl.flock

    def observe(fd, operation):
        # 실제 잠금 경합을 확인한 시점에만 대기 신호를 보냅니다.
        try:
            flock(fd, operation | fcntl.LOCK_NB)
        except BlockingIOError:
            blocked.set()
            flock(fd, operation)

    monkeypatch.setattr(fcntl, "flock", observe)
    return blocked


@pytest.mark.parametrize("same", [True, False])
def test_parallel_approvals(approvals, contended, monkeypatch, tmp_path, same):
    first, approve_first = approvals()
    repo = first.repo
    if not same:
        repo = tmp_path / "independent"
        repo.mkdir()
        git(repo, "init", "-b", "main")
        git(repo, "config", "user.name", "test")
        git(repo, "config", "user.email", "test@example.com")
        git(repo, "config", "commit.gpgsign", "false")
        git(repo, "commit", "--allow-empty", "-m", "init")
    second, approve_second = approvals(repo)
    entered, release, tested = Event(), Event(), Event()
    run = wiring.run_command

    def observe(args, cwd, **kwargs):
        if args[0] == sys.executable:
            if cwd == first.path:
                entered.set()
                assert release.wait(15)
            if cwd == second.path:
                tested.set()
        return run(args, cwd, **kwargs)

    monkeypatch.setattr(wiring, "run_command", observe)
    with ThreadPoolExecutor(2) as pool:
        a = pool.submit(approve_first)
        try:
            assert entered.wait(5)
            b = pool.submit(approve_second)
            if same:
                assert contended.wait(5)
                assert not tested.is_set()
            else:
                assert tested.wait(5)
                assert b.result(timeout=5) is RunState.SUCCEEDED
        finally:
            release.set()
        assert a.result(timeout=10) is RunState.SUCCEEDED
        assert b.result(timeout=10) is RunState.SUCCEEDED
        assert tested.is_set()
    assert not git(repo, "status", "--porcelain")


def test_linked_worktree_waits_for_other_process(approvals, contended, tmp_path):
    repo = tmp_path / "repo"
    linked = tmp_path / "linked"
    git(repo, "worktree", "add", "-b", "linked", str(linked))
    wt, approve = approvals(linked)
    script = """
import fcntl, sys
with open(sys.argv[1], 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print('ready', flush=True)
    sys.stdin.read()
"""
    command = [sys.executable, "-c", script, str(repo / ".git" / "banjang-merge.lock")]
    with ThreadPoolExecutor(1) as pool:
        with subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        ) as child:
            try:
                assert child.stdout.readline().strip() == "ready"
                result = pool.submit(approve)
                assert contended.wait(5)
                assert not result.done()
                head = git(repo, "rev-parse", "HEAD")
                assert git(wt.path, "rev-parse", "HEAD") == head
            finally:
                child.terminate()
        assert result.result(timeout=10) is RunState.SUCCEEDED
    assert (linked / "b").exists()
    assert not (repo / "b").exists()
