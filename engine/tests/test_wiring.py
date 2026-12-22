import shutil
from contextlib import closing
from datetime import UTC, datetime, timedelta

import pytest

from banjang.git import git
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun, build_steps, parse_review
from banjang.workflow import load_workflow


@pytest.fixture
def job(tmp_path, flow):
    with closing(EventStore(tmp_path / "db")) as store:
        workflow = load_workflow(flow)
        workflow.review.kind = "agent"
        run = WorkflowRun.start(store, workflow)
        try:
            yield run
        finally:
            if run.worktree.path.exists():
                from banjang.git import remove_worktree

                remove_worktree(run.worktree)


def test_approval(job):
    wt = job.worktree
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert wt.branch.startswith("banjang/run-")
    assert (wt.repo / "a").read_text() == "old\n"
    assert "+added" in job.diff()
    assert git(wt.path, "diff", "--cached") == ""
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert resumed.worktree == wt
    assert resumed.execute("approve").state is RunState.SUCCEEDED
    assert (wt.repo / "a").read_text() == "new\n"
    assert not wt.path.exists()
    assert not git(wt.repo, "branch", "--list", wt.branch)
    assert job.store.events(job.run_id)[-1]["type"] == "worktree_removed"
    assert job.execute().state is RunState.SUCCEEDED


def test_dirty_original(job):
    job.execute()
    original = job.worktree.repo / "a"
    original.write_text("사용자 변경")
    assert job.execute("approve").state is RunState.FAILED
    assert original.read_text() == "사용자 변경"
    assert not job.worktree.path.exists()


def test_merge_again(job):
    job.execute()
    steps = build_steps(job.workflow, job.worktree)
    assert steps.merge().ok
    head = git(job.worktree.repo, "rev-parse", "HEAD")
    assert steps.merge().ok
    assert git(job.worktree.repo, "rev-parse", "HEAD") == head


def test_missing_worktree(job):
    job.execute()
    shutil.rmtree(job.worktree.path)
    assert job.execute().state is RunState.FAILED
    assert not git(job.worktree.repo, "branch", "--list", job.worktree.branch)


@pytest.mark.parametrize("waiting", [False, True])
def test_timeout(job, waiting):
    if waiting:
        job.execute()
    job.deadline = datetime.now(UTC)
    expected = RunState.SUCCEEDED if waiting else RunState.FAILED
    assert job.execute("approve" if waiting else "resume").state is expected
    assert not job.worktree.path.exists()


def test_parse_review():
    assert parse_review('{"approved":true,"feedback":""}').approved
    assert parse_review('{"approved":false,"feedback":"수정"}').feedback == "수정"
    for text in ("oops", "[]", '{"approved":"false","feedback":""}'):
        result = parse_review(text)
        assert not result.approved and not result.retryable


def test_merge_conflict_preserves_original(job):
    job.execute()
    repo = job.worktree.repo
    (repo / "a").write_text("원본에서 수정")
    git(repo, "commit", "-am", "local")
    before = git(repo, "rev-parse", "HEAD")
    assert job.execute("approve").state is RunState.FAILED
    assert git(repo, "rev-parse", "HEAD") == before
    assert (repo / "a").read_text() == "원본에서 수정"
    assert not git(repo, "status", "--porcelain")


def test_timeout_after_implementation(job, monkeypatch):
    from banjang.adapters import claude
    from banjang.adapters.base import AgentResult, AgentStatus

    def implement(*args, **kwargs):
        job.deadline = datetime.now(UTC)
        return AgentResult(AgentStatus.SUCCESS, "완료")

    monkeypatch.setattr(claude, "run_agent", implement)
    assert job.execute().state is RunState.FAILED
    steps = [
        e["payload"]["step"]
        for e in job.store.events(job.run_id)
        if e["type"] == "step_started"
    ]
    assert steps == ["implementing"]


@pytest.mark.parametrize("action", ["approve", "reject", "resume"])
def test_next_day_decision(job, monkeypatch, action):
    assert job.execute().state is RunState.AWAITING_APPROVAL
    if action == "resume":
        job.store.append(
            job.run_id,
            "state_changed",
            {"from": "awaiting_approval", "to": "merging", "reason": "승인"},
        )

    class Tomorrow(datetime):
        @classmethod
        def now(cls, tz=None):
            return super().now(tz) + timedelta(days=1)

    monkeypatch.setattr("banjang.wiring.datetime", Tomorrow)
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert Tomorrow.now(UTC) > resumed.deadline
    if action != "resume":
        assert resumed.execute().state is RunState.AWAITING_APPROVAL
        assert "+added" in resumed.diff()
    expected = RunState.REJECTED if action == "reject" else RunState.SUCCEEDED
    assert resumed.execute(action, "보류").state is expected
    assert not resumed.worktree.path.exists()
