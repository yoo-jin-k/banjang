import re
import shutil
import sys
from contextlib import closing
from datetime import UTC, datetime, timedelta

import pytest

from banjang.git import GitError, git
from banjang.orchestrator import Orchestrator
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun, build_steps, commit_title, parse_review
from banjang.workflow import load_workflow


@pytest.mark.parametrize(
    ("task", "expected"),
    [
        (" \n\t 뺄셈 추가  \r\n두 번째 줄", "뺄셈 추가"),
        ("가" * 73, "가" * 72),
        ("명령을 추가해 주세요.\n다음", "명령을 추가"),
        ("명령을 추가해주세요", "명령을 추가"),
        ("파일을 열어 주세요.", "파일을 열어 주세요"),
        ("문서 갱신.", "문서 갱신"),
        ("", "demo"),
        (" \n\t ", "demo"),
    ],
)
def test_commit_title(task, expected):
    assert commit_title(task, "demo") == expected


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


@pytest.mark.parametrize(
    "state",
    [RunState.CREATED, RunState.IMPLEMENTING, RunState.TESTING, RunState.REVIEWING],
    ids=lambda state: state.value,
)
def test_resume_next_day_keeps_changes(job, monkeypatch, state):
    class Interrupted(Exception):
        pass

    execute = Orchestrator._execute

    def interrupt(engine, task, snap):
        if snap.state is state:
            raise Interrupted
        return execute(engine, task, snap)

    if state is not RunState.CREATED:
        with monkeypatch.context() as patch:
            patch.setattr(Orchestrator, "_execute", interrupt)
            with pytest.raises(Interrupted):
                job.execute()
        last = job.store.events(job.run_id)[-1]
        assert last["type"] == "step_started"
        assert last["payload"]["step"] == state.value

    change = job.worktree.path / "draft.txt"
    change.write_text("중단 전 변경")

    class Tomorrow(datetime):
        @classmethod
        def now(cls, tz=None):
            return super().now(tz) + timedelta(days=1)

    monkeypatch.setattr("banjang.wiring.datetime", Tomorrow)
    monkeypatch.setattr("banjang.store._now", lambda: Tomorrow.now(UTC).isoformat())
    resumed = WorkflowRun.resume_job(job.store, job.run_id)
    assert resumed.execute().state is RunState.AWAITING_APPROVAL
    assert job.worktree.path.is_dir()
    assert change.read_text() == "중단 전 변경"


def test_resumed_deadline_survives_reopen_and_expires(job, monkeypatch):
    now = datetime.now(UTC) + timedelta(days=1)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz)

    monkeypatch.setattr("banjang.wiring.datetime", Clock)
    monkeypatch.setattr("banjang.store._now", lambda: now.isoformat())
    resumed = WorkflowRun.resume_job(job.store, job.run_id)
    timeout = job.workflow.limits.run_timeout_seconds
    assert resumed.deadline == now + timedelta(seconds=timeout)
    now = resumed.deadline + timedelta(seconds=1)
    reopened = WorkflowRun.open(job.store, job.run_id)
    assert reopened.deadline == resumed.deadline
    assert reopened.execute().state is RunState.FAILED
    assert reasons(job)[-1] == "실행 시간 초과"


def test_revision_starts_only_one_deadline(job):
    assert job.execute().state is RunState.AWAITING_APPROVAL
    job.revise("추가 요청")
    resumed = WorkflowRun.resume_job(job.store, job.run_id)
    assert resumed.deadline == job.deadline
    assert not any(e["type"] == "run_resumed" for e in job.store.events(job.run_id))


def test_approval(job):
    wt = job.worktree
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert re.fullmatch(r"feature/task_[0-9a-f]{8}", wt.branch)
    assert (wt.repo / "a").read_text() == "old\n"
    assert "+added" in job.diff()
    assert git(wt.path, "diff", "--cached") == ""
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert resumed.worktree == wt
    assert resumed.execute("approve").state is RunState.SUCCEEDED
    assert git(wt.repo, "log", "-1", "--format=%s").strip() == "수정"
    assert (wt.repo / "a").read_text() == "new\n"
    assert not wt.path.exists()
    assert not git(wt.repo, "branch", "--list", wt.branch)
    assert job.store.events(job.run_id)[-1]["type"] == "worktree_removed"
    assert job.execute().state is RunState.SUCCEEDED


def test_approval_uses_title(tmp_path, flow):
    workflow = load_workflow(flow)
    workflow.title = "입력 검증 추가"
    workflow.branch = "feature/input_check"
    with closing(EventStore(tmp_path / "db")) as store:
        job = WorkflowRun.start(store, workflow)
        assert job.worktree.branch == workflow.branch
        assert job.execute().state is RunState.AWAITING_APPROVAL
        resumed = WorkflowRun.open(store, job.run_id)
        assert resumed.execute("approve").state is RunState.SUCCEEDED
        assert not git(workflow.repo, "branch", "--list", workflow.branch)
        assert git(workflow.repo, "log", "-1", "--format=%s").strip() == workflow.title


def test_dirty_original(job):
    job.execute()
    original = job.worktree.repo / "a"
    original.write_text("사용자 변경")
    assert job.execute("approve").state is RunState.AWAITING_APPROVAL
    assert original.read_text() == "사용자 변경"
    assert job.store.run(job.run_id)["finished_at"] is None
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert resumed.execute().state is RunState.AWAITING_APPROVAL
    assert "+added" in resumed.diff()
    original.write_text("old\n")
    assert resumed.execute("approve").state is RunState.SUCCEEDED
    assert original.read_text() == "new\n"
    assert not job.worktree.path.exists()
    assert not git(job.worktree.repo, "branch", "--list", job.worktree.branch)


def test_reject_after_merge_failure(job):
    job.execute()
    wt = job.worktree
    (wt.repo / "a").write_text("보존")
    assert job.execute("approve").state is RunState.AWAITING_APPROVAL
    assert job.execute("reject", "보류").state is RunState.REJECTED
    assert not wt.path.exists()
    assert not git(wt.repo, "branch", "--list", wt.branch)
    assert (wt.repo / "a").read_text() == "보존"


@pytest.mark.parametrize("applied", [True, False])
def test_resume_interrupted_merge(job, applied):
    job.execute()
    wt = job.worktree
    job.store.append(
        job.run_id,
        "state_changed",
        {"from": "awaiting_approval", "to": "merging", "reason": "승인"},
    )
    job.store.append(job.run_id, "step_started", {"step": "merging", "attempt": 1})
    if applied:
        job.workflow.tests.command = [
            sys.executable,
            "-c",
            "from pathlib import Path; Path('output').touch()",
        ]
        assert build_steps(job.workflow, wt).merge().ok
    else:
        (wt.repo / "a").write_text("변경")
    before = git(wt.repo, "rev-parse", "HEAD")
    resumed = WorkflowRun.open(job.store, job.run_id)
    expected = RunState.SUCCEEDED if applied else RunState.AWAITING_APPROVAL
    assert resumed.execute().state is expected
    assert git(wt.repo, "rev-parse", "HEAD") == before
    assert not (wt.repo / "output").exists()
    assert wt.path.exists() is not applied
    if not applied:
        assert "+added" in resumed.diff()
        assert job.store.run(job.run_id)["finished_at"] is None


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
    assert git(job.worktree.repo, "branch", "--list", job.worktree.branch)


def test_recreated_user_branch_survives(job):
    wt = job.worktree
    git(wt.repo, "worktree", "remove", str(wt.path))
    git(wt.repo, "branch", "-D", wt.branch)
    git(wt.repo, "branch", wt.branch)
    head = git(wt.repo, "rev-parse", wt.branch)
    assert job.execute().state is RunState.FAILED
    assert git(wt.repo, "rev-parse", wt.branch) == head


def test_old_run_name(job):
    data = job.workflow.model_dump(mode="json")
    del data["branch"]
    branch = "banjang/run-1234"
    git(job.worktree.path, "branch", "-m", branch)
    job.worktree.branch = branch
    key = job.store.start_run(
        job.workflow.task,
        job.workflow.repo,
        worktree={"workflow": data, "branch": branch, "path": str(job.worktree.path)},
    )
    previous = WorkflowRun.open(job.store, key)
    assert previous.worktree == job.worktree
    assert previous.failure() is None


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
    branch = git(repo, "branch", "--show-current")
    diff = job.diff()
    assert job.execute("approve").state is RunState.AWAITING_APPROVAL
    change = job.store.events(job.run_id)[-1]["payload"]
    assert change["reason"] == "병합 충돌: a"
    assert job.store.run(job.run_id)["finished_at"] is None
    assert git(repo, "branch", "--show-current") == branch
    assert git(repo, "rev-parse", "HEAD") == before
    assert (repo / "a").read_text() == "원본에서 수정"
    assert not git(repo, "status", "--porcelain")
    wt = job.worktree
    assert wt.path.exists() and git(repo, "branch", "--list", wt.branch)
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert not git(wt.path, "status", "--porcelain")
    assert not git(wt.path, "ls-files", "-u")
    assert resumed.diff() == diff
    assert "+added" in diff and "+new" in diff
    (wt.path / "c").write_text("extra")
    git(wt.path, "add", "c")
    staged = git(wt.path, "diff", "--cached")
    (wt.path / "c").write_text("updated")
    assert "+updated" in resumed.diff()
    assert git(wt.path, "diff", "--cached") == staged
    git(wt.path, "commit", "-am", "extra")
    head = git(wt.path, "rev-parse", "HEAD")
    with pytest.raises(GitError):
        git(wt.path, "merge", "--no-edit", before.strip())
    unmerged = git(wt.path, "ls-files", "-u")
    assert unmerged
    assert resumed.execute("approve").state is RunState.AWAITING_APPROVAL
    reason = job.store.events(job.run_id)[-1]["payload"]["reason"]
    assert "해결되지 않은 병합 충돌: a" in reason
    assert git(wt.path, "ls-files", "-u") == unmerged
    assert git(wt.path, "rev-parse", "HEAD") == head
    (wt.path / "a").write_text("new\n")
    git(wt.path, "add", "a")
    git(wt.path, "commit", "-m", "resolve")
    assert "+new" in resumed.diff()
    assert resumed.execute("approve").state is RunState.SUCCEEDED
    assert (repo / "a").read_text() == "new\n"
    assert (repo / "b").read_text() == "added\n"
    assert not wt.path.exists()
    assert not git(repo, "branch", "--list", wt.branch)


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


def test_combined_failure_and_retry(job):
    from banjang.git import remove_worktree

    job.workflow.tests.command = [
        sys.executable,
        "-c",
        (
            "from pathlib import Path; "
            "assert not (Path('left').exists() and Path('right').exists()), 'incompatible'"
        ),
    ]
    other = WorkflowRun.start(job.store, job.workflow)
    repo = job.worktree.repo
    try:
        for run, name in [(job, "left"), (other, "right")]:
            (run.worktree.path / name).touch()
            assert run.execute().state is RunState.AWAITING_APPROVAL
        assert job.execute("approve").state is RunState.SUCCEEDED
        before = git(repo, "rev-parse", "HEAD")
        assert other.execute("approve").state is RunState.AWAITING_APPROVAL
        reason = job.store.events(other.run_id)[-1]["payload"]["reason"]
        assert reason.startswith("병합 전 테스트 실패") and "incompatible" in reason
        assert git(repo, "rev-parse", "HEAD") == before
        assert (repo / "left").exists() and not (repo / "right").exists()
        assert not git(repo, "status", "--porcelain")
        path = other.worktree.path
        assert (path / "left").exists() and (path / "right").exists()
        assert git(path, "rev-parse", "HEAD^2") == before
        (path / "right").rename(path / "compatible")
        assert other.execute("approve").state is RunState.SUCCEEDED
        assert (repo / "compatible").exists()
        assert (repo / "left").exists()
    finally:
        if other.worktree.path.exists():
            remove_worktree(other.worktree)


def test_merge_tests_exact_commit(job, tmp_path):
    job.execute()
    repo = job.worktree.repo
    (repo / "upstream").touch()
    git(repo, "add", "upstream")
    git(repo, "commit", "-m", "upstream")
    record = tmp_path / "tested"
    job.workflow.tests.command = [
        sys.executable,
        "-c",
        (
            "import subprocess, sys; from pathlib import Path; "
            "assert Path('upstream').exists() and Path('b').exists(); "
            "Path(sys.argv[1]).write_bytes(subprocess.check_output(['git','rev-parse','HEAD'])); "
            "Path('output').touch(); Path('a').write_text('generated')"
        ),
        str(record),
    ]
    assert job.execute("approve").state is RunState.SUCCEEDED
    assert git(repo, "rev-parse", "HEAD") == record.read_text()
    assert "수정" in git(repo, "log", "-1", "--format=%s")
    assert (repo / "a").read_text() == "new\n"
    assert not (repo / "output").exists()
    assert not git(repo, "status", "--porcelain")
    assert any(
        "테스트 통과 후 병합" in e["payload"].get("reason", "")
        for e in job.store.events(job.run_id)
    )


@pytest.mark.parametrize("error", ["시간 초과", "실행 불가"])
def test_merge_test_error(job, error):
    job.execute()
    wt = job.worktree
    before = git(wt.repo, "rev-parse", "HEAD")
    job.workflow.tests.timeout_seconds = 1
    job.workflow.tests.command = (
        [sys.executable, "-c", "import threading; threading.Event().wait()"]
        if error == "시간 초과"
        else [str(wt.path / "missing-command")]
    )
    assert job.execute("approve").state is RunState.AWAITING_APPROVAL
    reason = job.store.events(job.run_id)[-1]["payload"]["reason"]
    assert reason.startswith("병합 전 테스트 실패") and error in reason
    assert git(wt.repo, "rev-parse", "HEAD") == before
    assert (wt.path / "b").exists() and not (wt.repo / "b").exists()


@pytest.mark.parametrize("change", ["commit", "dirty", "branch"])
def test_original_changed_during_tests(job, change):
    job.execute()
    repo = job.worktree.repo
    before = git(repo, "rev-parse", "HEAD")
    job.workflow.tests.command = [
        sys.executable,
        "-c",
        """import sys, subprocess
from pathlib import Path
repo, change = sys.argv[1:]
def git(*args):
    subprocess.run(["git", *args], cwd=repo, check=True)
if change == "branch":
    git("switch", "-c", "other")
else:
    (Path(repo) / "external").touch()
    if change == "commit":
        git("add", "external")
        git("commit", "-m", "external")
""",
        str(repo),
        change,
    ]
    assert job.execute("approve").state is RunState.AWAITING_APPROVAL
    assert "다시 승인" in job.store.events(job.run_id)[-1]["payload"]["reason"]
    assert not (repo / "b").exists()
    assert (repo / "a").read_text() == "old\n"
    if change == "commit":
        assert git(repo, "log", "-1", "--format=%s").strip() == "external"
    else:
        assert git(repo, "rev-parse", "HEAD") == before
        if change == "branch":
            assert git(repo, "branch", "--show-current").strip() == "other"
        else:
            assert (repo / "external").exists()


def test_retry_does_not_commit_failed_test_output(job):
    job.execute()
    wt = job.worktree
    job.workflow.tests.command = [
        sys.executable,
        "-c",
        (
            "from pathlib import Path; Path('output').touch(); "
            "print('x' * 4000 + 'end'); raise SystemExit(1)"
        ),
    ]
    assert job.execute("approve").state is RunState.AWAITING_APPROVAL
    reason = job.store.events(job.run_id)[-1]["payload"]["reason"]
    assert reason.startswith("병합 전 테스트 실패") and reason.endswith("end")
    assert "앞부분 생략" in reason
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert resumed.execute("approve").state is RunState.AWAITING_APPROVAL
    assert (wt.path / "output").exists()
    assert not git(wt.path, "ls-files", "output")
    (wt.path / "output").unlink()
    assert resumed.execute("approve").state is RunState.SUCCEEDED
    assert not (wt.repo / "output").exists()


def reasons(job):
    return [
        event["payload"]["reason"]
        for event in job.store.events(job.run_id)
        if event["type"] == "state_changed"
    ]


@pytest.mark.parametrize("failure", ["setup", "test"])
def test_prepare_and_retry(job, tmp_path, monkeypatch, failure):
    import shlex

    from banjang.adapters import claude

    history = tmp_path / "history"
    prompts = []
    original = claude.run_agent

    def agent(prompt, cwd, **options):
        prompts.append(prompt)
        assert "준비 명령은 반장이" in prompt
        assert len(options["allowed_commands"]) == 1
        assert shlex.split(options["allowed_commands"][0]) == job.workflow.tests.command
        with history.open("a") as log:
            log.write("agent\n")
        return original(prompt, cwd, **options)

    def command(name, attempt):
        return [
            sys.executable,
            "-c",
            (
                f"from pathlib import Path; p = Path({str(history)!r}); "
                f"p.open('a').write('{name}\\n'); "
                f"exit(int({name == failure} and p.read_text().count('{name}') == {attempt}))"
            ),
        ]

    monkeypatch.setattr(claude, "run_agent", agent)
    job.workflow.review.kind = "none"
    job.workflow.tests.setup = command("setup", 2)
    job.workflow.tests.command = command("test", 1)
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert len(prompts) == 2
    assert "테스트가 실패" in prompts[1]
    if failure == "setup":
        assert "준비 명령 실패" in prompts[1]
    assert job.execute("approve").state is RunState.SUCCEEDED
    expected = ["setup", "agent", "setup"]
    if failure == "test":
        expected.append("test")
    expected.extend(["agent", "setup", "test", "setup", "test"])
    assert history.read_text().splitlines() == expected


@pytest.mark.parametrize(
    ("script", "reason"),
    [
        ("exit(1)", "종료 코드 1"),
        ("open('generated', 'w').close()", ".gitignore"),
        ("open('a', 'w').close()", ".gitignore"),
    ],
)
def test_prepare_blocks_agent(job, monkeypatch, script, reason):
    from banjang.adapters import claude

    monkeypatch.setattr(claude, "run_agent", lambda *a, **kw: pytest.fail("AI 호출"))
    job.workflow.tests.setup = [sys.executable, "-c", script]
    assert job.execute().state is RunState.FAILED
    assert reason in reasons(job)[-1]


def test_prepare_after_implementation(job):
    job.workflow.tests.setup = [
        sys.executable,
        "-c",
        "from pathlib import Path; Path('output').touch() if Path('b').exists() else None",
    ]
    assert job.execute().state is RunState.FAILED
    assert ".gitignore" in reasons(job)[-1]


def test_skip_tests(job, monkeypatch):
    from banjang.adapters import claude
    from banjang.adapters.base import AgentResult, AgentStatus

    def implement(prompt, cwd, **options):
        assert "allowed_commands" not in options
        assert "테스트 명령" not in prompt
        (cwd / "a").write_text("new\n")
        return AgentResult(AgentStatus.SUCCESS, "완료")

    monkeypatch.setattr(claude, "run_agent", implement)
    job.workflow.review.kind = "none"
    job.workflow.tests = None
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert "테스트 생략" in reasons(job)
    assert job.execute("approve").state is RunState.SUCCEEDED
    assert reasons(job)[-1] == "테스트 관문 없이 병합 성공"


def test_previous_workflow(job, monkeypatch):
    from banjang.adapters import claude
    from banjang.adapters.base import AgentResult, AgentStatus

    data = job.workflow.model_dump(mode="json")
    data["tests"] = {"command": ["/usr/bin/true"], "timeout_seconds": 120}
    data["review"] = {"kind": "none"}
    key = job.store.start_run(
        job.workflow.task,
        job.workflow.repo,
        worktree={
            "workflow": data,
            "branch": job.worktree.branch,
            "path": str(job.worktree.path),
        },
    )
    monkeypatch.setattr(
        claude, "run_agent", lambda *a, **kw: AgentResult(AgentStatus.SUCCESS, "완료")
    )
    previous = WorkflowRun.resume_job(job.store, key)
    assert previous.workflow.tests.setup is None
    assert previous.execute().state is RunState.AWAITING_APPROVAL
    assert "테스트 생략" in reasons(previous)


def test_resume_revision_and_merge(job, monkeypatch):
    from banjang.adapters import claude
    from banjang.adapters.base import AgentResult, AgentStatus

    job.execute()
    job.deadline = datetime.now(UTC) - timedelta(days=1)
    job.revise("첫 의견")
    reopened = WorkflowRun.open(job.store, job.run_id)
    assert job.deadline == reopened.deadline > datetime.now(UTC)
    prompts = []

    def agent(prompt, cwd, read_only=False, **kwargs):
        assert cwd == job.worktree.path
        prompts.append(prompt)
        if read_only:
            return AgentResult(AgentStatus.SUCCESS, '{"approved":true,"feedback":""}')
        assert (cwd / "b").read_text() == "added\n"
        (cwd / "b").write_text("revised\n")
        return AgentResult(AgentStatus.SUCCESS, "완료")

    monkeypatch.setattr(claude, "run_agent", agent)
    assert reopened.execute().state == RunState.AWAITING_APPROVAL
    assert len(prompts) == 2 and all("첫 의견" in text for text in prompts)
    assert reopened.execute("approve").state == RunState.SUCCEEDED
    assert (job.worktree.repo / "b").read_text() == "revised\n"


@pytest.mark.parametrize(
    "failure", ["not_run", "limit", "tests", "error", "review", "timeout"]
)
def test_revision_failure_keeps_worktree(job, monkeypatch, failure):
    from banjang.adapters import claude
    from banjang.adapters.base import AgentResult, AgentStatus

    job.execute()
    job.revise("수정해 주세요")
    path = job.worktree.path

    def agent(prompt, cwd, **kwargs):
        if failure == "tests":
            (cwd / "a").write_text("invalid")
        status = {
            "not_run": AgentStatus.NOT_RUN,
            "limit": AgentStatus.USAGE_LIMITED,
        }.get(failure, AgentStatus.SUCCESS)
        return AgentResult(status, "중단")

    monkeypatch.setattr(claude, "run_agent", agent)
    if failure == "error":
        job.workflow.tests.command = [str(path / "missing")]
    if failure == "timeout":
        job.deadline = datetime.now(UTC)
    snap = job.execute()
    assert snap.state == RunState.AWAITING_APPROVAL
    payload = job.store.events(job.run_id)[-1]["payload"]
    if failure == "review":
        assert payload["review"] == "unfinished"
        assert payload["reason"] == "검토 응답 형식 오류"
        assert "revision_failed" not in payload
    else:
        assert payload["revision_failed"] is True and payload["reason"]
    assert (path / "b").read_text() == "added\n"
    if failure == "tests":
        assert (path / "a").read_text() == "invalid"
        assert job.execute("approve").state == RunState.AWAITING_APPROVAL
    assert job.execute("reject", "보류").state == RunState.REJECTED


def test_revise_after_merge_test_artifacts(job):
    job.execute()
    wt = job.worktree
    job.workflow.tests.command = [
        sys.executable,
        "-c",
        "open('artifact', 'w').close(); exit(1)",
    ]
    assert job.execute("approve").state == RunState.AWAITING_APPROVAL
    name = git(wt.path, "rev-parse", "--git-path", "banjang-test-head")
    marker = wt.path / name.strip()
    before = job.store.events(job.run_id)
    with pytest.raises(ValueError, match="테스트가 남긴 파일"):
        job.revise("다시")
    assert marker.exists() and job.store.events(job.run_id) == before
    (wt.path / "artifact").unlink()
    job.revise("추가 파일")
    assert not marker.exists()
    (wt.path / "extra").write_text("추가")
    resumed = WorkflowRun.open(job.store, job.run_id)
    assert resumed.execute().state == RunState.AWAITING_APPROVAL
    assert resumed.execute("approve").state == RunState.SUCCEEDED
    assert (wt.repo / "extra").read_text() == "추가"


def test_review_response_boundaries():
    valid = '{"approved":true,"feedback":"좋아요"}'
    fence = "```"
    assert parse_review(f"{fence}json\n{valid}\n{fence}").approved
    assert parse_review(valid + valid).outcome == "unfinished"
    assert parse_review("설명 " + valid).outcome == "unfinished"
    assert parse_review('{"approved":false,"feedback":" "}').feedback == "수정 요청"
    assert len(parse_review(valid.replace("좋아요", "가" * 5000)).feedback) == 4000


def test_separate_review_retry_and_revision(job, monkeypatch):
    from banjang.adapters import claude, codex
    from banjang.adapters.base import AgentResult, AgentStatus
    from banjang.workflow import AgentChoice

    job.workflow.review.agent = AgentChoice(kind="codex", model="review-model")
    worker = claude.run_agent
    prompts = []
    reviews = []

    def implement(prompt, cwd, **options):
        assert not options["read_only"]
        prompts.append(prompt)
        return worker(prompt, cwd, **options)

    def review(prompt, cwd, **options):
        assert options["read_only"] and options["model"] == "review-model"
        assert cwd == job.worktree.path and "수정" in prompt
        assert len(prompt.encode()) < 100000 and "잘렸습니다" in prompt
        reviews.append(prompt)
        answer = '{"approved":true,"feedback":"확인 완료"}'
        if len(reviews) == 1:
            answer = '{"approved":false,"feedback":"a 경계값 누락"}'
        return AgentResult(AgentStatus.SUCCESS, answer, cost_usd=0.03)

    monkeypatch.setattr(claude, "run_agent", implement)
    monkeypatch.setattr(codex, "run_agent", review)
    monkeypatch.setattr("banjang.wiring.worktree_diff", lambda wt: "변경" * 80000)
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert len(prompts) == 2 and "검토 수정 요청:\na 경계값 누락" in prompts[1]
    events = job.store.events(job.run_id)
    assert events[-1]["payload"]["review"] == "passed"
    assert events[-2]["payload"]["cost_usd"] == 0.03
    assert events[-2]["payload"]["cost_kind"] == "estimated"
    job.revise("추가 의견")
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert len(reviews) == 3 and "추가 의견" in reviews[-1]


@pytest.mark.parametrize(
    "case",
    ["failed", "not_run", "usage_limited", "timeout", "login", "invalid", "changes"],
)
def test_review_keeps_tested_work(job, monkeypatch, case):
    from banjang import billing
    from banjang.adapters import codex
    from banjang.adapters.base import AgentResult, AgentStatus
    from banjang.workflow import AgentChoice

    job.workflow.review.agent = AgentChoice(kind="codex")
    calls = []

    def auth(agent, cwd):
        method = (
            "not_logged_in" if case == "login" and agent == "codex" else "subscription"
        )
        return billing.AuthCheck(agent=agent, method=method, detail="로그인 확인")

    def review(*args, **options):
        calls.append(options)
        if case == "timeout":
            raise TimeoutError
        if case == "changes":
            return AgentResult(
                AgentStatus.SUCCESS, '{"approved":false,"feedback":"누락"}'
            )
        if case == "invalid":
            return AgentResult(AgentStatus.SUCCESS, "잘못된 응답")
        return AgentResult(AgentStatus(case), "검토 중단")

    monkeypatch.setattr(billing, "check_auth", auth)
    monkeypatch.setattr(codex, "run_agent", review)
    assert job.execute().state is RunState.AWAITING_APPROVAL
    assert (job.worktree.path / "a").read_text() == "new\n"
    payload = job.store.events(job.run_id)[-1]["payload"]
    assert "revision_failed" not in payload and payload["reason"]
    if case == "changes":
        assert payload["review"] == "changes_requested" and payload["reason"] == "누락"
        assert len(calls) == job.workflow.limits.max_retries + 1
    else:
        assert payload["review"] == "unfinished"
        assert len(calls) == (0 if case == "login" else 1)


def test_old_review_config_and_skip(job):
    from banjang.workflow import Workflow

    data = job.workflow.model_dump()
    data["review"] = {"kind": "agent"}
    assert Workflow.model_validate(data).review.agent is None
    job.workflow.review.kind = "none"
    assert job.execute().state is RunState.AWAITING_APPROVAL
    change = job.store.events(job.run_id)[-1]["payload"]
    assert change["review"] == "skipped" and change["reason"] == "검토 생략"


def test_stop_separate_reviewer(job, monkeypatch):
    from banjang.adapters import codex
    from banjang.replay import replay
    from banjang.workflow import AgentChoice

    job.workflow.review.agent = AgentChoice(kind="codex")
    stopped = False

    def check_running():
        if stopped:
            raise InterruptedError

    def stop(prompt, cwd, **options):
        nonlocal stopped
        stopped = True
        options["check_running"]()

    monkeypatch.setattr(codex, "run_agent", stop)
    with pytest.raises(InterruptedError):
        job.execute(check_running=check_running)
    events = job.store.events(job.run_id)
    assert replay(events).state is RunState.REVIEWING
    assert events[-1]["type"] == "step_started"
    assert (job.worktree.path / "a").read_text() == "new\n"


def test_adapter_timeout_reason():
    from banjang.adapters.claude import parse_agent_output
    from banjang.adapters.codex import parse_codex_output
    from banjang.runner import CommandResult

    for parse in (parse_agent_output, parse_codex_output):
        result = parse(CommandResult([], None, "", "", "시간 초과: 1초"))
        assert "시간 초과" in result.summary
