import sys
from contextlib import closing

import pytest

from banjang import adapters
from banjang.adapters.base import AgentResult, AgentStatus
from banjang.git import git, remove_worktree, snapshot
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun, discard_job
from banjang.workflow import load_workflow

WAITING = RunState.AWAITING_APPROVAL


@pytest.fixture
def job(flow, tmp_path):
    workflow = load_workflow(flow)
    workflow.limits.max_retries = 1
    workflow.tests.command = [
        sys.executable,
        "-c",
        "from pathlib import Path; assert 'new' in Path('a').read_text()",
    ]
    with closing(EventStore(tmp_path / "db")) as store:
        run = WorkflowRun.start(store, workflow)
        try:
            assert run.execute().state is WAITING
            yield run
        finally:
            if run.worktree.path.exists():
                remove_worktree(run.worktree)


def change(repo, content="upstream\n"):
    if content is None:
        (repo / "a").unlink()
    else:
        (repo / "a").write_text(content)
    (repo / "other").write_text("original only")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "upstream")


def conflict(job, content="upstream\n"):
    change(job.worktree.repo, content)
    assert job.execute("approve").state is WAITING
    assert job.store.events(job.run_id)[-1]["payload"]["reason"] == "병합 충돌: a"
    return snapshot(job.worktree.repo)


def worker(job, monkeypatch, content=None):
    prompts = []

    def implement(prompt, cwd, **kwargs):
        prompts.append(prompt)
        if content is not None:
            (cwd / "a").write_text(content)
        return AgentResult(AgentStatus.SUCCESS, "완료")

    adapter = getattr(adapters, job.workflow.agent.kind)
    monkeypatch.setattr(adapter, "run_agent", implement)
    return prompts


def resolve(job, monkeypatch, content="upstream\nnew\n"):
    prompts = worker(job, monkeypatch, content)
    assert job.execute().state is WAITING
    assert len(prompts) == 1 and "충돌 파일: a" in prompts[0]
    assert "git 명령은 실행하지 마세요" in prompts[0]
    assert not git(job.worktree.path, "status", "--porcelain")
    assert "original only" not in job.diff()
    assert "+new" in job.diff()


@pytest.mark.parametrize("again", [False, True])
def test_resolve_and_approve(job, monkeypatch, again):
    repo = job.worktree.repo
    before = conflict(job)
    (job.worktree.path / "extra").write_text("keep")
    job.revise("합쳐 주세요")
    assert "<<<<<<<" in (job.worktree.path / "a").read_text()
    resolve(job, monkeypatch)
    assert snapshot(repo) == before
    if again:
        conflict(job, "latest\n")
        job.revise("다시 합쳐 주세요")
        resolve(job, monkeypatch, "latest\nnew\n")
    candidate, _ = snapshot(job.worktree.path)
    assert job.execute("approve").state is RunState.SUCCEEDED
    assert snapshot(repo) == (candidate, "")
    expected = "latest" if again else "upstream"
    assert (repo / "a").read_text() == f"{expected}\nnew\n"
    assert (repo / "extra").read_text() == "keep"


def test_document_heading_after_resolution(job, monkeypatch):
    conflict(job)
    job.revise("합치기")
    content = "Heading\n=======\nupstream\nnew\n|||||||\n"
    resolve(job, monkeypatch, content)
    assert job.execute("approve").state is RunState.SUCCEEDED
    assert (job.worktree.repo / "a").read_text() == content


@pytest.mark.parametrize("marker", ["<<<<<<<", ">>>>>>>"])
def test_single_conflict_boundary(job, monkeypatch, marker):
    before = conflict(job)
    job.revise("합치기")
    worker(job, monkeypatch, f"upstream\nnew\n{marker}\n")
    assert job.execute().state is WAITING
    last = job.store.events(job.run_id)[-1]["payload"]
    assert "병합 충돌 표시가 남아 있습니다: a" in last["reason"]
    assert git(job.worktree.path, "ls-files", "-u")
    assert snapshot(job.worktree.repo) == before


@pytest.mark.parametrize("committed", [True, False])
def test_resume_with_conflict_record_only(job, monkeypatch, committed):
    before = conflict(job)
    job.revise("합치기")
    path = job.worktree.path
    record = path / git(path, "rev-parse", "--git-path", "banjang-conflicts").strip()
    if committed:
        (path / "a").write_text("upstream\nnew\n")
        git(path, "add", "a")
        git(path, "commit", "-m", "merge")
    else:
        git(path, "merge", "--abort")
    assert record.exists()
    candidate = snapshot(path)
    worker(job, monkeypatch)
    reopened = WorkflowRun.resume_job(job.store, job.run_id)
    assert reopened.execute().state is WAITING
    assert snapshot(path) == candidate
    if committed:
        assert not record.exists()
        assert reopened.execute("approve").state is RunState.SUCCEEDED
        assert snapshot(job.worktree.repo) == candidate
    else:
        assert record.exists()
        with pytest.raises(ValueError, match="진행 중이던 병합"):
            reopened.revise("다시 합치기")
        assert reopened.execute("approve").state is WAITING
        assert snapshot(job.worktree.repo) == before


@pytest.mark.parametrize("revise", [True, False])
def test_completed_merge_record_at_approval(job, monkeypatch, revise):
    conflict(job)
    job.revise("합치기")
    path = job.worktree.path
    record = path / git(path, "rev-parse", "--git-path", "banjang-conflicts").strip()
    saved = record.read_bytes()
    resolve(job, monkeypatch)
    record.write_bytes(saved)
    if revise:
        job.revise("추가 수정")
        assert not record.exists()
        worker(job, monkeypatch)
        assert job.execute().state is WAITING
    assert job.execute("approve").state is RunState.SUCCEEDED


@pytest.mark.parametrize("skip", [False, True])
def test_retry_then_reopen(job, monkeypatch, skip):
    before = conflict(job)
    job.revise("합치기")
    if skip:
        job.workflow.tests = None
    else:
        job.workflow.tests.command = [str(job.worktree.path / "must-not-run")]
    prompts = worker(job, monkeypatch)
    assert job.execute().state is WAITING
    assert len(prompts) == 2
    assert all("충돌 파일: a" in prompt for prompt in prompts)
    last = job.store.events(job.run_id)[-1]["payload"]
    assert last["revision_failed"]
    assert "병합 충돌 표시가 남아 있습니다: a" in last["reason"]
    assert job.execute("approve").state is WAITING
    assert snapshot(job.worktree.repo) == before
    reopened = WorkflowRun.open(job.store, job.run_id)
    reopened.revise("다시 합치기")
    resolve(reopened, monkeypatch)
    assert reopened.execute("approve").state is RunState.SUCCEEDED


@pytest.mark.parametrize("action", ["resume", "discard", "reject"])
def test_interrupted_resolution(job, monkeypatch, action):
    before = conflict(job)
    job.revise("합치기")

    def interrupt(prompt, cwd, **kwargs):
        (cwd / "partial").write_text("keep")
        raise InterruptedError

    adapter = getattr(adapters, job.workflow.agent.kind)
    monkeypatch.setattr(adapter, "run_agent", interrupt)
    with pytest.raises(InterruptedError):
        job.execute()
    assert git(job.worktree.path, "ls-files", "-u")
    if action == "discard":
        discard_job(job.store, job.run_id)
    else:
        reopened = WorkflowRun.resume_job(job.store, job.run_id)
        if action == "resume":
            resolve(reopened, monkeypatch)
            assert "+keep" in reopened.diff()
        else:
            worker(reopened, monkeypatch)
            assert reopened.execute().state is WAITING
            assert git(job.worktree.path, "ls-files", "-u")
        assert reopened.execute("reject").state is RunState.REJECTED
    assert not job.worktree.path.exists()
    assert snapshot(job.worktree.repo) == before


@pytest.mark.parametrize("content", [None, "binary\0data"])
def test_unsupported_conflict(job, content):
    before = conflict(job, content)
    work = snapshot(job.worktree.path)
    events = job.store.events(job.run_id)
    with pytest.raises(ValueError, match="직접 합쳐야 하는 충돌입니다: a"):
        job.revise("합치기")
    assert job.store.events(job.run_id) == events
    assert snapshot(job.worktree.repo) == before
    assert snapshot(job.worktree.path) == work
    assert (job.worktree.path / "a").read_text() == "new\n"
    assert not (job.worktree.path / "other").exists()


def test_conflict_gone_before_revision(job, monkeypatch):
    conflict(job)
    change(job.worktree.repo, "old\n")
    job.revise("합치기")
    assert (job.worktree.path / "other").exists()
    prompts = worker(job, monkeypatch)
    assert job.execute().state is WAITING
    assert "충돌 파일" not in prompts[0]
    assert job.execute("approve").state is RunState.SUCCEEDED


@pytest.mark.parametrize("dirty", [True, False])
def test_other_merge_failures(job, monkeypatch, dirty):
    repo = job.worktree.repo
    if dirty:
        (repo / "local").touch()
    else:
        job.workflow.tests.command = [sys.executable, "-c", "raise SystemExit(1)"]
    assert job.execute("approve").state is WAITING
    before = snapshot(job.worktree.path)
    change(repo)
    job.revise("다른 수정")
    assert snapshot(job.worktree.path) == before
    prompts = worker(job, monkeypatch)
    assert job.execute().state is WAITING
    assert all("충돌 파일" not in prompt for prompt in prompts)


def test_both_added(job, monkeypatch):
    repo = job.worktree.repo
    (repo / "b").write_text("original\n")
    git(repo, "add", "b")
    git(repo, "commit", "-m", "original")
    assert job.execute("approve").state is WAITING
    job.revise("합치기")
    assert "<<<<<<<" in (job.worktree.path / "b").read_text()
    (job.worktree.path / "b").write_text("original\nadded\n")
    prompts = worker(job, monkeypatch)
    assert job.execute().state is WAITING
    assert "충돌 파일: b" in prompts[0]
    assert job.execute("approve").state is RunState.SUCCEEDED
    assert (repo / "b").read_text() == "original\nadded\n"


def test_changed_merge_head(job, monkeypatch):
    before = conflict(job)
    job.revise("합치기")
    path = job.worktree.path
    pending = path / git(path, "rev-parse", "--git-path", "MERGE_HEAD").strip()
    head = git(path, "rev-parse", "HEAD")
    pending.write_text(git(path, "rev-parse", "HEAD^"))
    worker(job, monkeypatch, "upstream\nnew\n")
    assert job.execute().state is WAITING
    last = job.store.events(job.run_id)[-1]["payload"]
    assert last["revision_failed"] and "병합 대상 커밋" in last["reason"]
    assert git(path, "rev-parse", "HEAD") == head
    assert job.execute("approve").state is WAITING
    assert snapshot(job.worktree.repo) == before
