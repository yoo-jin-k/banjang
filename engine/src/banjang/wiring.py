"""실행 시간 제한은 승인 대기 전까지 적용하며 사람의 결정과 로컬 병합에는 적용하지 않습니다."""

import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from . import billing
from .adapters import claude
from .adapters.base import AgentStatus
from .git import GitError, Worktree, create_worktree, git, remove_worktree
from .orchestrator import Orchestrator, ReviewResult, Steps
from .replay import RunSnapshot, replay
from .runner import CommandResult, run_command
from .state import RunState, is_terminal
from .store import EventStore
from .workflow import Workflow

RUN_PREFIX = "banjang/run-"


def parse_review(text: str) -> ReviewResult:
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        data = None
    if (
        not isinstance(data, dict)
        or type(data.get("approved")) is not bool
        or not isinstance(data.get("feedback"), str)
    ):
        return ReviewResult(False, "검토 응답 형식 오류", retryable=False)
    return ReviewResult(data["approved"], data["feedback"])


def worktree_diff(wt: Worktree) -> str:
    # 새 파일도 보여 주되 실제 인덱스의 스테이징 상태를 보존합니다.
    with TemporaryDirectory() as directory:
        env = {**os.environ, "GIT_INDEX_FILE": str(Path(directory) / "index")}
        for args in (
            ["read-tree", "HEAD"],
            ["add", "-A"],
            ["diff", "--cached", "--no-ext-diff", "HEAD"],
        ):
            result = run_command(["git", *args], wt.path, env=env)
            if not result.ok:
                raise GitError(result)
        return result.stdout


def merge_worktree(wt: Worktree, message: str) -> CommandResult:
    try:
        if not git(wt.repo, "branch", "--show-current").strip():
            return CommandResult([], None, "", "", "원본 브랜치가 없습니다.")
        merge_head = (
            wt.repo / git(wt.repo, "rev-parse", "--git-path", "MERGE_HEAD").strip()
        )
        if merge_head.exists():
            return CommandResult([], None, "", "", "원본에서 병합이 진행 중입니다.")
        if git(wt.path, "status", "--porcelain", "--untracked-files=all"):
            if git(wt.repo, "status", "--porcelain", "--untracked-files=all"):
                return CommandResult(
                    [], None, "", "", "원본 작업 트리에 변경이 있습니다."
                )
            git(wt.path, "add", "-A")
            git(wt.path, "commit", "-m", message)
        commit = git(wt.path, "rev-parse", "HEAD").strip()
        check = run_command(
            ["git", "merge-base", "--is-ancestor", commit, "HEAD"], wt.repo
        )
        if check.exit_code != 1:
            return check
        if git(wt.repo, "status", "--porcelain", "--untracked-files=all"):
            return CommandResult([], None, "", "", "원본 작업 트리에 변경이 있습니다.")
        result = run_command(
            ["git", "merge", "--no-edit", "--no-overwrite-ignore", commit], wt.repo
        )
        if (
            not result.ok
            and merge_head.exists()
            and merge_head.read_text().strip() == commit
        ):
            git(wt.repo, "merge", "--abort")
        return result
    except GitError as exc:
        return exc.result


def build_steps(workflow: Workflow, worktree: Worktree) -> Steps:
    agent = workflow.agent
    tests = workflow.tests

    def invoke(prompt, *, read_only=False):
        result = claude.run_agent(
            prompt,
            worktree.path,
            model=agent.model,
            timeout=agent.timeout_seconds,
            read_only=read_only,
            billing=workflow.billing,
        )
        steps.cost["cost_usd"] = result.cost_usd
        if workflow.billing is billing.BillingMode.SUBSCRIPTION:
            steps.cost["cost_kind"] = "estimated"
        return result

    def run_tests():
        return run_command(
            tests.command,
            worktree.path,
            timeout=tests.timeout_seconds,
            env=billing.subscription_env(os.environ),
        )

    def review():
        if workflow.review.kind == "none":
            return ReviewResult(True, "검토 생략")
        prompt = (
            "파일을 수정하지 말고 다음 작업과 변경 내용을 검토해 주세요. "
            '응답은 {"approved": true 또는 false, "feedback": "검토 의견"} 형식의 JSON만 작성하세요.\n'
            f"{workflow.task}\n{worktree_diff(worktree)}"
        )
        result = invoke(prompt, read_only=True)
        if result.status is not AgentStatus.SUCCESS:
            return ReviewResult(False, result.summary or "검토 실패", retryable=False)
        return parse_review(result.summary)

    steps = Steps(
        invoke, run_tests, review, lambda: merge_worktree(worktree, workflow.name)
    )
    return steps


def record_check(store: EventStore, key: str, check: billing.AuthCheck) -> None:
    payload = check.model_dump()
    if check.method == "unknown":
        payload["level"] = "warning"
    store.append(key, "billing_check", payload)
    billing.require_subscription(check)


@dataclass
class WorkflowRun:
    store: EventStore
    run_id: str
    workflow: Workflow
    worktree: Worktree
    deadline: datetime

    @classmethod
    def start(
        cls, store: EventStore, workflow: Workflow, *, run_id: str | None = None
    ) -> "WorkflowRun":
        if run_id is None and workflow.billing is billing.BillingMode.SUBSCRIPTION:
            billing.require_subscription(
                billing.check_auth(workflow.agent.kind, workflow.repo)
            )
        wt = create_worktree(workflow.repo, workflow.base, prefix=RUN_PREFIX)
        try:
            data = {
                "path": str(wt.path),
                "branch": wt.branch,
                "workflow": workflow.model_dump(mode="json"),
            }
            if run_id is None:
                key = store.start_run(workflow.task, workflow.repo, worktree=data)
            else:
                key = run_id
                store.append(key, "worktree_created", data)
        except Exception:
            remove_worktree(wt)
            raise
        return cls.open(store, key)

    @classmethod
    def open(cls, store: EventStore, run_id: str) -> "WorkflowRun":
        run = store.run(run_id)
        if run is None:
            raise ValueError("실행 ID를 찾을 수 없습니다.")
        events = store.events(run_id)
        data = next(
            (e["payload"] for e in events if e["type"] == "worktree_created"),
            None,
        )
        if not data or not data["branch"].startswith(RUN_PREFIX):
            raise ValueError("순서표 실행 기록이 없습니다.")
        workflow = Workflow.model_validate(data["workflow"])
        wt = Worktree(Path(run["repo"]), Path(data["path"]), data["branch"])
        started_at = next(
            (
                event["created_at"]
                for event in events
                if event["type"] == "state_changed"
            ),
            run["created_at"],
        )
        deadline = datetime.fromisoformat(started_at) + timedelta(
            seconds=workflow.limits.run_timeout_seconds
        )
        return cls(store, run_id, workflow, wt, deadline)

    def failure(self) -> str | None:
        if datetime.now(UTC) >= self.deadline:
            state = replay(self.store.events(self.run_id)).state
            if state not in {RunState.AWAITING_APPROVAL, RunState.MERGING}:
                return "실행 시간 초과"
        wt = self.worktree
        if not (wt.path / ".git").is_file():
            return "작업 트리가 없습니다."
        if not self._matches_worktree():
            return "작업 브랜치가 다릅니다."
        return None

    def _matches_worktree(self) -> bool:
        wt = self.worktree
        try:
            entries = git(wt.repo, "worktree", "list", "--porcelain", "-z").split(
                "\0\0"
            )
            return any(
                entry.startswith(f"worktree {wt.path.resolve()}\0")
                and f"branch refs/heads/{wt.branch}" in entry.split("\0")
                for entry in entries
            )
        except GitError:
            return False

    def diff(self) -> str:
        if replay(self.store.events(self.run_id)).state != RunState.AWAITING_APPROVAL:
            raise ValueError("승인 대기 상태에서만 변경을 조회할 수 있습니다.")
        if error := self.failure():
            raise ValueError(error)
        return worktree_diff(self.worktree)

    def execute(
        self,
        action: Literal["resume", "approve", "reject"] = "resume",
        reason: str = "",
    ) -> RunSnapshot:
        subscription = self.workflow.billing is billing.BillingMode.SUBSCRIPTION
        if action == "resume" and subscription:
            state = replay(self.store.events(self.run_id)).state
            if not is_terminal(state) and state not in {
                RunState.AWAITING_APPROVAL,
                RunState.MERGING,
            }:
                check = billing.check_auth(self.workflow.agent.kind, self.worktree.path)
                record_check(self.store, self.run_id, check)
        steps = build_steps(self.workflow, self.worktree)
        steps.failure = self.failure
        engine = Orchestrator(self.store, steps, self.workflow.limits.max_retries)
        if action == "approve":
            snap = engine.approve(self.run_id)
        elif action == "reject":
            snap = engine.reject(self.run_id, reason)
        else:
            snap = engine.resume(self.run_id)
        if is_terminal(snap.state) and not any(
            e["type"] == "worktree_removed" for e in self.store.events(self.run_id)
        ):
            if self.worktree.path.exists() and not self._matches_worktree():
                raise RuntimeError("등록된 작업 트리와 달라 자동 정리를 중단했습니다.")
            remove_worktree(self.worktree)
            self.store.append(
                self.run_id, "worktree_removed", {"branch": self.worktree.branch}
            )
        return snap
