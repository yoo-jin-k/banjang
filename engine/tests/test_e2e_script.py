from pathlib import Path

import pytest
from e2e_orchestration import (
    diff_summary,
    exit_code,
    finished,
    parse_args,
    run_plan,
    same_worktree,
    summarize,
)

ARGS = ["--repo", "/tmp/example", "--message", "함수를 추가해 주세요."]


def test_defaults():
    args = parse_args(ARGS)
    assert args.repo == Path("/tmp/example")
    assert args.lead == args.worker == "claude"
    assert args.lead_model is args.worker_model is None
    assert args.workflow is args.db is None
    assert args.decision == "reject"
    assert args.wait_seconds == 900
    assert args.max_tasks == 2
    assert args.revise == []


def test_revise_preserves_order_and_whitespace():
    args = parse_args(ARGS + ["--revise", " 가 ", "--revise", "나" * 4000])
    assert args.revise == [" 가 ", "나" * 4000]


def test_options():
    args = parse_args(
        ARGS
        + [
            "--lead",
            "codex",
            "--lead-model",
            "first",
            "--worker-model",
            "second",
            "--max-tasks",
            "1",
            "--decision",
            "keep",
        ]
    )
    assert (args.lead, args.lead_model) == ("codex", "first")
    assert (args.worker, args.worker_model) == ("claude", "second")
    assert args.max_tasks == 1
    assert args.decision == "keep"


@pytest.mark.parametrize(
    "extra",
    [
        ["--repo", "."],
        ["--revise", ""],
        ["--revise", " \n"],
        ["--revise", "가" * 4001],
        ["--max-tasks", "0"],
        ["--wait-seconds", "-1"],
        ["--decision", "merge"],
    ],
)
def test_invalid_options(extra):
    with pytest.raises(SystemExit) as error:
        parse_args(ARGS + extra)
    assert error.value.code == 2


def test_wait_and_success_are_decided_before_cleanup():
    states = ["awaiting_approval", "succeeded"]
    assert finished(states)
    assert exit_code(states) == 0
    assert not finished([])
    assert exit_code([]) == 1
    for state in ("created", "implementing", "testing", "reviewing", "merging"):
        assert not finished(states + [state])
    for state in ("failed", "usage_limited", "rejected"):
        assert finished(states + [state])
        assert exit_code(states + [state]) == 1


def test_summary_uses_last_implementation_and_failure():
    run = {"id": "one", "run_id": "123"}
    events = [
        {
            "type": "step_finished",
            "payload": {"step": step, "summary": summary},
        }
        for step, summary in [
            ("implementing", "first"),
            ("implementing", "가" * 501),
            ("testing", "test"),
        ]
    ]
    events.append(
        {"type": "state_changed", "payload": {"to": "failed", "reason": "실패"}}
    )
    detail = {"state": "failed", "attempt": 2, "events": events}
    assert summarize(run, detail) == {
        **run,
        "state": "failed",
        "attempt": 2,
        "implementation": "가" * 500,
        "reason": "실패",
    }


def test_diff_counts_files_beyond_preview():
    lines = ["diff --git a/a b/a"] + ["+line"] * 80 + ["diff --git a/b b/b"]
    assert diff_summary("\n".join(lines)) == {
        "files": ["a", "b"],
        "lines": 82,
        "preview": lines[:80],
    }


def test_summary_uses_last_approval_transition():
    state = "awaiting_approval"
    failed = {"to": state, "revision_failed": True, "reason": "검사 실패"}
    events = [{"type": "state_changed", "payload": failed}]
    detail = {"state": state, "attempt": 2, "events": events}
    summary = summarize({}, detail)
    assert summary["revision_failed"] is True
    assert summary["reason"] == "검사 실패"
    events.append({"type": "state_changed", "payload": {"to": state}})
    summary = summarize({}, detail)
    assert not summary.get("revision_failed")
    assert summary["reason"] == ""


def test_same_worktree_requires_matching_recorded_paths():
    def created(path):
        return {"type": "worktree_created", "payload": {"path": path}}

    before = {"events": [created("/one")]}
    assert same_worktree(before, before)
    assert not same_worktree(before, {"events": [created("/one"), created("/two")]})
    assert not same_worktree({"events": []}, {"events": []})


def test_failed_revision_blocks_approval(monkeypatch):
    options = ["--skip-tests", "--revise", "수정", "--decision", "approve"]
    args = parse_args(ARGS + options)
    state = "awaiting_approval"
    events = [{"type": "worktree_created", "payload": {"path": "/one"}}]
    failure = {"to": state, "reason": "검사 실패", "revision_failed": True}
    responses = {
        "/api/status": {"agents": [{"agent": "claude", "method": "subscription"}]},
        "/api/project-tests": {},
        "/api/chat": {
            "tasks": [{"id": "one"}],
            "reply": "",
            "files": [],
            "context": "",
            "warning": "",
        },
        "/api/plans": {"runs": [{"id": "one", "run_id": "123"}]},
        "/api/runs/123/diff": {"diff": "diff --git a/file b/file"},
        "/api/runs/123/revise": {"state": "implementing"},
    }

    def request(client, path, body=None):
        if path == "/api/runs/123":
            return {"state": state, "attempt": len(events), "events": events.copy()}
        if path.endswith("/revise"):
            assert body == {"feedback": "수정"}
            events.append({"type": "state_changed", "payload": failure})
        return responses[path]

    monkeypatch.setattr("e2e_orchestration.request", request)
    result = {}
    assert run_plan(None, args, result) == 1
    (revision,) = result["revisions"]
    assert revision["reason"] == "검사 실패"
    assert revision["attempt"] == 2
    assert revision["same_worktree"]
    assert revision["files"] == ["file"]
