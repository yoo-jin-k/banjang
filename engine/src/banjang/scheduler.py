"""독립 작업 동시 실행, 실패 전파, 사용량 제한 시 일시 정지 정책을 적용합니다."""

import asyncio
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from enum import StrEnum
from graphlib import CycleError, TopologicalSorter


@dataclass(frozen=True)
class TaskSpec:
    id: str
    task: str
    depends_on: tuple[str, ...] = ()


class TaskOutcome(StrEnum):
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    USAGE_LIMITED = "usage_limited"


class TaskStatus(StrEnum):
    PENDING = "pending"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    SKIPPED = "skipped"
    USAGE_LIMITED = "usage_limited"


@dataclass(frozen=True)
class TaskResult:
    outcome: TaskOutcome
    summary: str = ""


class PlanState(StrEnum):
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    PAUSED = "paused"


@dataclass(frozen=True)
class PlanResult:
    state: PlanState
    statuses: dict[str, TaskStatus]
    summaries: dict[str, str]


def validate_plan(tasks: Sequence[TaskSpec]) -> None:
    """작업 식별자와 의존 관계를 검사합니다."""
    if not tasks:
        raise ValueError("작업 계획이 비어 있습니다.")

    graph = {}
    allowed = "abcdefghijklmnopqrstuvwxyz0123456789-"
    for task in tasks:
        name = task.id
        if (
            not isinstance(name, str)
            or not 1 <= len(name) <= 32
            or name.startswith("-")
            or any(char not in allowed for char in name)
        ):
            raise ValueError(f"작업 ID 형식이 올바르지 않습니다: {name!r}")
        if name in graph:
            raise ValueError(f"작업 ID가 중복됩니다: {name}")
        if not isinstance(task.task, str) or not task.task.strip():
            raise ValueError(f"작업 내용이 비어 있습니다: {name}")
        graph[name] = task.depends_on

    for name, dependencies in graph.items():
        for parent in dependencies:
            if parent == name:
                raise ValueError(f"자기 자신에게 의존할 수 없습니다: {name}")
            if parent not in graph:
                raise ValueError(f"{name}의 선행 작업 {parent}이 계획에 없습니다.")
    try:
        TopologicalSorter(graph).prepare()
    except CycleError as exc:
        cycle = " -> ".join(exc.args[1])
        raise ValueError(f"순환 의존성이 있습니다: {cycle}") from exc


async def run_plan(
    tasks: Sequence[TaskSpec],
    run_task: Callable[[TaskSpec], TaskResult],
    *,
    max_parallel: int = 2,
    completed: dict[str, TaskStatus] | None = None,
    on_event: Callable[[str, dict], None] | None = None,
) -> PlanResult:
    """준비된 작업을 선언 순서대로 배정합니다."""
    tasks = tuple(tasks)
    validate_plan(tasks)
    if type(max_parallel) is not int or max_parallel < 1:
        raise ValueError("max_parallel은 1 이상의 정수여야 합니다.")

    statuses: dict[str, TaskStatus] = {task.id: TaskStatus.PENDING for task in tasks}
    for name, status in (completed or {}).items():
        if name not in statuses:
            raise ValueError(f"계획에 없는 작업입니다: {name}")
        if status == TaskStatus.SUCCEEDED:
            statuses[name] = TaskStatus.SUCCEEDED

    summaries: dict[str, str] = {}
    children: dict[str, list[str]] = {task.id: [] for task in tasks}
    for task in tasks:
        for parent in task.depends_on:
            children[parent].append(task.id)

    def emit(kind, **payload):
        if on_event is not None:
            on_event(kind, payload)

    def skip_descendants(failed):
        reason = f"선행 작업 {failed} 실패"
        queue = [failed]
        for parent in queue:
            for child in children[parent]:
                if statuses[child] != TaskStatus.PENDING:
                    continue
                statuses[child] = TaskStatus.SKIPPED
                summaries[child] = reason
                emit("task_skipped", task_id=child, reason=reason)
                queue.append(child)

    running: dict[str, asyncio.Task[TaskResult]] = {}
    limited = False
    while True:
        if not limited:
            for task in tasks:
                if len(running) >= max_parallel:
                    break
                if statuses[task.id] != TaskStatus.PENDING:
                    continue
                if any(statuses[p] != TaskStatus.SUCCEEDED for p in task.depends_on):
                    continue
                statuses[task.id] = TaskStatus.RUNNING
                emit("task_started", task_id=task.id)
                work = asyncio.to_thread(run_task, task)
                running[task.id] = asyncio.create_task(work)

        if not running:
            break

        # 함께 끝난 작업의 사용량 제한까지 확인한 뒤 빈 자리를 채웁니다.
        done, _ = await asyncio.wait(
            running.values(), return_when=asyncio.FIRST_COMPLETED
        )
        for name, future in list(running.items()):
            if future not in done:
                continue
            del running[name]
            try:
                result = future.result()
            # 작업 하나의 예외가 계획 전체를 멈추지 않도록 해당 작업만 실패로 기록합니다.
            except Exception as exc:  # noqa: BLE001
                message = f"{type(exc).__name__}: {exc}"[:500]
                result = TaskResult(TaskOutcome.FAILED, message)

            status = TaskStatus(result.outcome.value)
            statuses[name] = status
            summaries[name] = result.summary
            emit(
                "task_finished",
                task_id=name,
                status=status.value,
                summary=result.summary,
            )
            if status == TaskStatus.FAILED:
                skip_descendants(name)
            elif status == TaskStatus.USAGE_LIMITED:
                limited = True

    if TaskStatus.FAILED in statuses.values():
        state = PlanState.FAILED
    elif limited:
        state = PlanState.PAUSED
    else:
        state = PlanState.SUCCEEDED
    emit("plan_finished", state=state.value)
    return PlanResult(state, statuses, summaries)
