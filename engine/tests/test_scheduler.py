import asyncio
import threading

import pytest

from banjang.scheduler import (
    PlanState,
    TaskOutcome,
    TaskResult,
    TaskSpec,
    TaskStatus,
    run_plan,
    validate_plan,
)


def spec(name, *dependencies):
    return TaskSpec(name, "작업", dependencies)


def success(task):
    return TaskResult(TaskOutcome.SUCCEEDED, task.id)


def test_chain_runs_in_dependency_order():
    calls = []

    def run(task):
        calls.append(task.id)
        return success(task)

    tasks = [spec("c", "b"), spec("b", "a"), spec("a")]
    result = asyncio.run(run_plan(tasks, run))
    assert calls == ["a", "b", "c"]
    assert result.state == PlanState.SUCCEEDED


def test_diamond_runs_siblings_together_before_join():
    barrier = threading.Barrier(2, timeout=5)
    finished = set()
    lock = threading.Lock()

    def run(task):
        with lock:
            assert finished.issuperset(task.depends_on)
        if task.id in ("b", "c"):
            barrier.wait()
        with lock:
            finished.add(task.id)
        return success(task)

    tasks = [spec("a"), spec("b", "a"), spec("c", "a"), spec("d", "b", "c")]
    result = asyncio.run(run_plan(tasks, run))
    assert result.state == PlanState.SUCCEEDED
    assert finished == set("abcd")


def test_parallel_limit():
    lock = threading.Lock()
    barrier = threading.Barrier(2, timeout=5)
    active = peak = 0

    def run(task):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        try:
            if task.id in ("a", "b"):
                barrier.wait()
            return success(task)
        finally:
            with lock:
                active -= 1

    tasks = [spec(name) for name in "abcde"]
    result = asyncio.run(run_plan(tasks, run, max_parallel=2))
    assert result.state == PlanState.SUCCEEDED
    assert peak == 2


def test_serial_prefers_declaration_order_among_ready_tasks():
    calls = []

    def run(task):
        calls.append(task.id)
        return success(task)

    tasks = [spec("z", "b"), spec("b"), spec("a")]
    asyncio.run(run_plan(tasks, run, max_parallel=1))
    assert calls == ["b", "z", "a"]


def test_failure_skips_descendants_only():
    calls = []

    def run(task):
        calls.append(task.id)
        if task.id == "a":
            return TaskResult(TaskOutcome.FAILED, "실패")
        return success(task)

    tasks = [spec("a"), spec("c", "b"), spec("b", "a"), spec("x")]
    result = asyncio.run(run_plan(tasks, run, max_parallel=1))
    assert calls == ["a", "x"]
    assert result.state == PlanState.FAILED
    assert result.statuses == {
        "a": TaskStatus.FAILED,
        "b": TaskStatus.SKIPPED,
        "c": TaskStatus.SKIPPED,
        "x": TaskStatus.SUCCEEDED,
    }
    assert result.summaries["b"] == result.summaries["c"] == "선행 작업 a 실패"


def test_exception_is_a_bounded_failure():
    def run(task):
        raise RuntimeError("오류" * 500)

    result = asyncio.run(run_plan([spec("a")], run))
    assert result.statuses["a"] == TaskStatus.FAILED
    summary = result.summaries["a"]
    assert summary.startswith("RuntimeError: 오류")
    assert "Traceback" not in summary
    assert len(summary) <= 500


@pytest.mark.parametrize(
    ("other", "state"),
    [
        (TaskOutcome.SUCCEEDED, PlanState.PAUSED),
        (TaskOutcome.FAILED, PlanState.FAILED),
    ],
)
def test_limit_drains_running_tasks_and_stops_dispatch(other, state):
    release = threading.Event()

    def event(kind, data):
        if kind == "task_finished" and data["task_id"] == "a":
            release.set()

    def run(task):
        if task.id == "a":
            return TaskResult(TaskOutcome.USAGE_LIMITED)
        if task.id == "b":
            assert release.wait(5)
        return TaskResult(other, "완료")

    tasks = [spec("a"), spec("b"), spec("c"), spec("d", "a")]
    result = asyncio.run(run_plan(tasks, run, on_event=event))
    assert result.state == state
    assert result.statuses["a"] == TaskStatus.USAGE_LIMITED
    assert result.summaries["b"] == "완료"
    assert result.statuses["c"] == result.statuses["d"] == TaskStatus.PENDING


def test_resume_reuses_only_successes_without_events():
    calls = []
    events = []

    def run(task):
        calls.append(task.id)
        return success(task)

    def event(kind, data):
        events.append(data.get("task_id"))

    tasks = [spec("a"), spec("b", "a")]
    completed = {"a": TaskStatus.SUCCEEDED, "b": TaskStatus.USAGE_LIMITED}
    result = asyncio.run(run_plan(tasks, run, completed=completed, on_event=event))
    assert result.state == PlanState.SUCCEEDED
    assert calls == ["b"]
    assert "a" not in events


def test_resume_rejects_unknown_task():
    with pytest.raises(ValueError, match="unknown"):
        completed = {"unknown": TaskStatus.FAILED}
        asyncio.run(run_plan([spec("a")], success, completed=completed))


@pytest.mark.parametrize(
    "tasks",
    [
        [],
        [spec("")],
        [spec("-a")],
        [spec("A")],
        [spec("a_b")],
        [spec("한글")],
        [spec("a" * 33)],
        [spec("a"), spec("a")],
        [spec("a", "missing")],
        [spec("a", "a")],
        [TaskSpec("a", "  \t")],
    ],
)
def test_invalid_plan(tasks):
    with pytest.raises(ValueError):
        validate_plan(tasks)


def test_cycle_names_all_members():
    with pytest.raises(ValueError) as error:
        validate_plan([spec("one", "two"), spec("two", "one")])
    assert "one" in str(error.value)
    assert "two" in str(error.value)


@pytest.mark.parametrize("limit", [0, -1, 1.5, True])
def test_invalid_parallel_limit(limit):
    with pytest.raises(ValueError):
        asyncio.run(run_plan([spec("a")], success, max_parallel=limit))


def test_ordered_events_on_loop_thread():
    loop_thread = threading.get_ident()
    events = []

    def event(kind, data):
        assert threading.get_ident() == loop_thread
        events.append((kind, data))

    def run(task):
        assert threading.get_ident() != loop_thread
        return TaskResult(TaskOutcome.FAILED, "오류")

    asyncio.run(run_plan([spec("a"), spec("b", "a")], run, on_event=event))
    assert events == [
        ("task_started", {"task_id": "a"}),
        ("task_finished", {"task_id": "a", "status": "failed", "summary": "오류"}),
        ("task_skipped", {"task_id": "b", "reason": "선행 작업 a 실패"}),
        ("plan_finished", {"state": "failed"}),
    ]
