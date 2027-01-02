from contextlib import closing
from unittest.mock import Mock

import pytest

from banjang.adapters.base import AgentResult, AgentStatus
from banjang.orchestrator import Orchestrator, ReviewResult, Steps
from banjang.replay import replay
from banjang.runner import CommandResult
from banjang.state import InvalidTransition, RunState
from banjang.store import EventStore

PASS = CommandResult([], 0, "", "")
FAIL = CommandResult([], 1, "실패 로그", "")


@pytest.fixture
def store(tmp_path):
    with closing(EventStore(tmp_path / "events.db")) as db:
        yield db


@pytest.fixture
def steps():
    return Steps(
        Mock(return_value=AgentResult(AgentStatus.SUCCESS, "구현 완료")),
        Mock(return_value=PASS),
        Mock(return_value=ReviewResult(True, "")),
        Mock(return_value=PASS),
    )


def test_approval_after_restart(store, steps, tmp_path):
    engine = Orchestrator(store, steps)
    key = engine.start("작업", tmp_path)
    assert engine.resume(key).state is RunState.AWAITING_APPROVAL
    steps.merge.assert_not_called()
    store.close()
    with closing(EventStore(tmp_path / "events.db")) as db:
        engine = Orchestrator(db, steps)
        assert engine.approve(key).state is RunState.SUCCEEDED
        events = db.events(key)
        assert db.run(key)["status"] == "succeeded"
        assert db.unfinished_runs() == []
        assert [e["payload"]["to"] for e in events if e["type"] == "state_changed"] == [
            "implementing",
            "testing",
            "reviewing",
            "awaiting_approval",
            "merging",
            "succeeded",
        ]
        for kind in ("step_started", "step_finished"):
            logs = [e["payload"] for e in events if e["type"] == kind]
            assert [log["step"] for log in logs] == [
                "implementing",
                "testing",
                "reviewing",
                "merging",
            ]
            assert all(log["summary"] for log in logs)
        engine.resume(key)
        assert db.events(key) == events
        steps.merge.assert_called_once()


def test_feedback_and_shared_budget(store, steps, tmp_path):
    steps.run_tests.side_effect = [FAIL, PASS, PASS]
    steps.review.side_effect = [
        ReviewResult(False, "경계값 수정"),
        ReviewResult(True, ""),
    ]
    key = Orchestrator(store, steps).start("작업", tmp_path)
    prompts = [call.args[0] for call in steps.implement.call_args_list]
    assert "실패 로그" in prompts[1]
    assert "경계값 수정" in prompts[2]
    assert replay(store.events(key)).state is RunState.AWAITING_APPROVAL


@pytest.mark.parametrize("review_failure", [True, False])
def test_budget_exhausted(store, steps, tmp_path, review_failure):
    steps.run_tests.side_effect = [FAIL, PASS if review_failure else FAIL]
    steps.review.return_value = ReviewResult(False, "수정")
    key = Orchestrator(store, steps, max_retries=1).start("작업", tmp_path)
    if review_failure:
        events = store.events(key)
        assert replay(events).state is RunState.AWAITING_APPROVAL
        assert events[-1]["payload"]["review"] == "changes_requested"
        assert events[-1]["payload"]["reason"] == "수정"
    else:
        assert store.run(key)["status"] == "failed"
    assert steps.implement.call_count == 2


@pytest.mark.parametrize(
    ("status", "final"),
    [(AgentStatus.USAGE_LIMITED, "usage_limited"), (AgentStatus.NOT_RUN, "failed")],
)
def test_implementation_stops(store, steps, tmp_path, status, final):
    steps.implement.return_value = AgentResult(status, "중단")
    key = Orchestrator(store, steps).start("작업", tmp_path)
    assert store.run(key)["status"] == final
    steps.run_tests.assert_not_called()


def test_tests_unavailable(store, steps, tmp_path):
    steps.run_tests.return_value = CommandResult([], None, "", "", "시간 초과")
    key = Orchestrator(store, steps).start("작업", tmp_path)
    assert store.run(key)["status"] == "failed"
    steps.implement.assert_called_once()


def test_reject_and_invalid_decisions(store, steps, tmp_path):
    engine = Orchestrator(store, steps)
    key = engine.start("작업", tmp_path)
    assert engine.reject(key, "보류").state is RunState.REJECTED
    assert store.events(key)[-2]["payload"]["reason"] == "보류"
    with pytest.raises(InvalidTransition):
        engine.approve(key)
    with pytest.raises(InvalidTransition):
        engine.reject(key, "재거절")
    steps.merge.assert_not_called()


def test_resume_incomplete_test(store, steps, tmp_path):
    steps.run_tests.side_effect = [RuntimeError("중단"), PASS]
    with pytest.raises(RuntimeError, match="중단"):
        Orchestrator(store, steps).start("작업", tmp_path)
    key = store.unfinished_runs()[0]["id"]
    before = store.events(key)
    assert before[-1]["type"] == "step_started"
    store.close()
    with closing(EventStore(tmp_path / "events.db")) as db:
        engine = Orchestrator(db, steps)
        assert engine.resume(key).state is RunState.AWAITING_APPROVAL
        assert engine.approve(key).state is RunState.SUCCEEDED
        steps.implement.assert_called_once()
        assert steps.run_tests.call_count == 2
        events = db.events(key)
        assert events[: len(before)] == before
        assert [e["seq"] for e in events] == list(range(1, len(events) + 1))


def test_merge_failure(store, steps, tmp_path):
    steps.merge.return_value = FAIL
    engine = Orchestrator(store, steps)
    key = engine.start("작업", tmp_path)
    assert engine.approve(key).state is RunState.AWAITING_APPROVAL
    assert store.run(key)["finished_at"] is None
    change = store.events(key)[-1]["payload"]
    assert change["reason"] == "병합 종료 코드 1"
    assert engine.resume(key).state is RunState.AWAITING_APPROVAL
    steps.merge.assert_called_once()
    steps.merge.return_value = PASS
    assert engine.approve(key).state is RunState.SUCCEEDED
    assert steps.merge.call_count == 2
    steps.implement.assert_called_once()


def test_restart_keeps_retry_limit_and_feedback(store, steps, tmp_path):
    success = AgentResult(AgentStatus.SUCCESS, "완료")
    steps.implement.side_effect = [success, RuntimeError("중단"), success]
    steps.run_tests.return_value = FAIL
    with pytest.raises(RuntimeError, match="중단"):
        Orchestrator(store, steps, max_retries=1).start("작업", tmp_path)
    key = store.unfinished_runs()[0]["id"]
    store.close()
    with closing(EventStore(tmp_path / "events.db")) as db:
        snap = Orchestrator(db, steps).resume(key)
        assert snap.state is RunState.FAILED
        assert snap.attempt == 2
        _, interrupted, resumed = steps.implement.call_args_list
        assert interrupted == resumed
        assert "실패 로그" in resumed.args[0]


def test_terminal_transition_before_final_status(store, steps, tmp_path, monkeypatch):
    engine = Orchestrator(store, steps)
    key = engine.start("작업", tmp_path)
    with monkeypatch.context() as patch:
        patch.setattr(store, "finish_run", Mock(side_effect=RuntimeError("중단")))
        with pytest.raises(RuntimeError, match="중단"):
            engine.approve(key)
    assert engine.resume(key).state is RunState.SUCCEEDED
    assert store.run(key)["status"] == "succeeded"
    steps.merge.assert_called_once()


def test_batch_rolls_back_on_serialization_error(store, tmp_path):
    key = store.start_run("작업", tmp_path)
    before = store.events(key)
    with pytest.raises(TypeError):
        store.append_events(
            key,
            [("step_finished", {}), ("state_changed", {"to": object()})],
            len(before),
        )
    assert store.events(key) == before


def test_revision_retry_budget_and_prompts(store, steps, tmp_path):
    steps.run_tests.side_effect = [FAIL, PASS, FAIL, PASS, PASS, PASS]
    steps.review.side_effect = [
        ReviewResult(True, ""),
        ReviewResult(True, ""),
        ReviewResult(False, "검토 로그"),
        ReviewResult(True, ""),
    ]
    engine = Orchestrator(store, steps, max_retries=1)
    key = engine.start("원래 작업", tmp_path)
    for i, text in enumerate(["첫 의견", "두 번째 의견"], 1):
        store.append(
            key,
            "state_changed",
            {"from": "awaiting_approval", "to": "implementing", "reason": text},
        )
        snap = Orchestrator(store, steps).resume(key)
        assert snap.state == RunState.AWAITING_APPROVAL and snap.attempt == 2 + 2 * i
    prompts = [call.args[0] for call in steps.implement.call_args_list]
    assert "실패 로그" in prompts[3] and "첫 의견" in prompts[3]
    for prompt in prompts[4:]:
        assert prompt.index("원래 작업") < prompt.index("첫 의견")
        assert prompt.index("첫 의견") < prompt.index("이번 요청")
        assert "두 번째 의견" in prompt
    assert "검토 로그" in prompts[5]


@pytest.mark.parametrize("during", [False, True])
@pytest.mark.parametrize(
    "error", ["실행 시간 초과", "작업 트리가 없습니다.", "작업 브랜치가 다릅니다."]
)
def test_review_failure_boundary(store, steps, tmp_path, during, error):
    from banjang.orchestrator import RUN_TIMEOUT

    key = store.start_run("작업", tmp_path)
    current = "created"
    for target in ("implementing", "testing", "reviewing"):
        store.append(
            key, "state_changed", {"from": current, "to": target, "reason": "진행"}
        )
        current = target

    def failure():
        if replay(store.events(key)).state is RunState.REVIEWING and (
            not during or steps.review.called
        ):
            return error
        return None

    steps.failure = failure
    snap = Orchestrator(store, steps).resume(key)
    assert steps.review.call_count == int(during)
    expected = RunState.AWAITING_APPROVAL if error == RUN_TIMEOUT else RunState.FAILED
    assert snap.state is expected
    change = [e["payload"] for e in store.events(key) if e["type"] == "state_changed"][
        -1
    ]
    assert change["review"] == "unfinished" and change["reason"] == error


@pytest.mark.parametrize("size", [501, 4000, 4001])
def test_implementation_summary_limit(store, steps, tmp_path, size):
    text = "🔧" * size
    steps.implement.return_value = AgentResult(AgentStatus.SUCCESS, text)
    key = Orchestrator(store, steps).start("작업", tmp_path)
    events = store.events(key)
    finished = next(e["payload"] for e in events if e["type"] == "step_finished")
    change = next(e["payload"] for e in events if e["payload"].get("to") == "testing")
    marker = "…(뒷부분 생략)"
    expected = text if size <= 4000 else text[: 4000 - len(marker)] + marker
    assert finished["summary"] == change["reason"] == expected
    assert len(expected) == min(size, 4000)
