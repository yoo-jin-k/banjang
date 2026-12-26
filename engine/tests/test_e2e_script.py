from pathlib import Path

import pytest
from e2e_orchestration import diff_summary, exit_code, finished, parse_args, summarize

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
