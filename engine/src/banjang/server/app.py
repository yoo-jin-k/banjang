import asyncio
import json
import sqlite3
from collections.abc import Callable
from concurrent.futures import Future
from contextlib import asynccontextmanager, closing, contextmanager
from pathlib import Path
from threading import Event, Lock, Semaphore
from weakref import WeakValueDictionary

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteError

from .. import billing, lead, scheduler
from ..git import GitError, git
from ..orchestrator import RUN_TIMEOUT
from ..replay import replay
from ..state import InvalidTransition, RunState, is_terminal
from ..store import EventStore
from ..usage import UsageCache
from ..wiring import WAIT_FOR_MERGE, WorkflowRun, dependency_states, discard_job
from ..workflow import Review, Tests, Workflow, load_workflow, normalize_branch
from . import auth, workspace
from .login import Logins
from .models import (
    ChatReply,
    ChatRequest,
    CompactReply,
    Detail,
    Diff,
    Notification,
    PlanRequest,
    PlanRun,
    PlanStarted,
    ProjectTests,
    ProjectTestsRequest,
    RejectRequest,
    Result,
    ReviseRequest,
    RunList,
    StartRequest,
    Subscribe,
    Usage,
)
from .project_tests import parse_command, project_settings

STOP_TIMEOUT_SECONDS = 10
STOPPABLE = {RunState.IMPLEMENTING, RunState.TESTING, RunState.REVIEWING}

Runner = Callable[[EventStore, str, str, str], None]


def run_workflow(
    store: EventStore, key: str, action: str, reason: str, *, check_running=lambda: None
):
    WorkflowRun.resume_job(store, key).execute(
        action, reason, check_running=check_running
    )


def stopped(store: EventStore, events: list[dict], state: RunState) -> bool:
    if state == RunState.CREATED:
        return all(
            parent == RunState.SUCCEEDED
            for parent in dependency_states(store, events).values()
        )
    return state in {
        RunState.IMPLEMENTING,
        RunState.TESTING,
        RunState.REVIEWING,
        RunState.MERGING,
    }


def detail(store: EventStore, key: str, *, idle: bool = False) -> Detail:
    with store.conn:
        store.conn.execute("BEGIN")
        row = store.run(key)
        if row is None:
            raise HTTPException(404, "실행을 찾을 수 없습니다.")
        events = store.events(key)
        snap = replay(events)
        if idle and row["finished_at"] is None:
            row["stopped"] = stopped(store, events, snap.state)
    return Detail(run=row, state=snap.state, attempt=snap.attempt, events=events)


def task_result(state: RunState) -> scheduler.TaskResult:
    if state in {RunState.AWAITING_APPROVAL, RunState.SUCCEEDED}:
        return scheduler.TaskResult(scheduler.TaskOutcome.SUCCEEDED)
    if state == RunState.USAGE_LIMITED:
        return scheduler.TaskResult(scheduler.TaskOutcome.USAGE_LIMITED)
    return scheduler.TaskResult(scheduler.TaskOutcome.FAILED)


def create_app(
    store_path: Path,
    token: str,
    allowed_origins=auth.DEFAULT_ORIGINS,
    runner: Runner = run_workflow,
) -> FastAPI:
    if not token:
        raise ValueError("인증 토큰이 필요합니다.")
    path = Path(store_path)
    origins = tuple(allowed_origins)
    active: set[str] = set()
    interrupting: set[str] = set()
    discarding: set[str] = set()
    stops: dict[str, Future[Result]] = {}
    guard = Lock()
    tasks = set()
    limits = WeakValueDictionary()
    logins = Logins()

    def idle(key: str) -> bool:
        return key not in active or key in interrupting or key in discarding

    def interrupt(store: EventStore, key: str, reason: str) -> None:
        # 알림을 받은 화면이 예약 해제 전에 조회해도 중단을 볼 수 있어야 합니다.
        with guard:
            interrupting.add(key)
        store.append(key, "run_interrupted", {"reason": reason})

    def release_dependents(completed: str | None = None) -> list[str]:
        failures = {
            RunState.FAILED: "실패로",
            RunState.REJECTED: "거절로",
            RunState.USAGE_LIMITED: "사용량 제한으로",
        }
        ready = []
        with closing(EventStore(path)) as store, guard:
            pending = {
                row["run_id"]: json.loads(row["payload"])["depends_on"]
                for row in store.conn.execute(
                    "SELECT run_id, payload FROM events JOIN runs ON runs.id=run_id "
                    "WHERE type='dependencies_set' AND finished_at IS NULL"
                )
            }
            changed = {completed} if completed else None
            while changed is None or changed:
                failed = set()
                for key, parents in pending.items():
                    if key in active or (
                        changed is not None
                        and not any(p["run_id"] in changed for p in parents)
                    ):
                        continue
                    events = store.events(key)
                    if replay(events).state != RunState.CREATED:
                        continue
                    states = dependency_states(store, events)
                    for name, state in states.items():
                        if state in failures:
                            reason = f"선행 작업 {name} {failures[state]} 시작하지 않았습니다."
                            store.fail_waiting(key, reason, len(events))
                            failed.add(key)
                            break
                    else:
                        if completed and all(
                            state == RunState.SUCCEEDED for state in states.values()
                        ):
                            ready.append(key)
                changed = failed
            active.update(ready)
        return ready

    @asynccontextmanager
    async def lifespan(_app):
        await asyncio.to_thread(release_dependents)
        try:
            yield
        finally:
            await logins.close()
            while tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

    app = FastAPI(
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )
    app.state.stopping = False

    @app.middleware("http")
    async def access(request: Request, call_next):
        if not auth.authorized(request, token):
            return auth.error(401, "인증이 필요합니다.")
        return await call_next(request)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(origins),
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
    )

    @app.middleware("http")
    async def check_origin(request: Request, call_next):
        # 브라우저 사전 요청에도 같은 Origin 정책과 오류 형식을 적용합니다.
        if not auth.allowed(request, origins):
            return auth.error(403, "허용되지 않은 Origin입니다.")
        return await call_next(request)

    @app.exception_handler(StarletteError)
    async def http_error(request, exc):
        if exc.status_code not in auth.CODES:
            return auth.error(422, "지원하지 않는 요청입니다.")
        return auth.error(exc.status_code, exc.detail)

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        return auth.error(422, "요청 필드를 확인해 주세요.")

    @app.exception_handler(sqlite3.Error)
    async def database_error(request, exc):
        return auth.error(409, "실행 기록을 읽거나 저장할 수 없습니다.")

    usage_cache = UsageCache()

    @app.get("/api/usage")
    async def usage(refresh: bool = False) -> Usage:
        return await asyncio.to_thread(usage_cache.get, refresh)

    app.include_router(logins.router)

    @app.get("/api/status")
    def status() -> billing.Status:
        return billing.status()

    @app.get("/api/runs")
    def runs() -> RunList:
        # 예약과 같은 순서로 잠근 뒤 한 시점의 실행 행과 이벤트를 읽습니다.
        with closing(EventStore(path)) as store, guard, store.conn:
            store.conn.execute("BEGIN")
            rows = store.conn.execute("SELECT * FROM runs ORDER BY created_at DESC, id")
            result = []
            for row in rows:
                item = dict(row)
                key = item["id"]
                if item["finished_at"] is None and idle(key):
                    try:
                        events = store.events(key)
                        state = replay(events).state
                        item["stopped"] = stopped(store, events, state)
                    except (
                        InvalidTransition,
                        json.JSONDecodeError,
                        KeyError,
                        TypeError,
                    ):
                        item["stopped"] = False
                result.append(item)
            return RunList(result)

    @app.get("/api/runs/{key}")
    def get_run(key: str) -> Detail:
        with closing(EventStore(path)) as store, guard:
            return detail(store, key, idle=idle(key))

    @app.get("/api/runs/{key}/diff")
    def diff(key: str) -> Diff:
        with closing(EventStore(path)) as store:
            if detail(store, key).state != RunState.AWAITING_APPROVAL:
                raise HTTPException(409, "승인 대기 중에만 조회할 수 있습니다.")
            try:
                return Diff(diff=WorkflowRun.open(store, key).diff())
            except (ValueError, GitError, OSError) as exc:
                raise HTTPException(409, "변경 내용을 조회할 수 없습니다.") from exc

    @contextmanager
    def reserve(store, key, action, initial):
        # 대기 중인 실행의 잘못된 재개 요청이 병합 직후의 예약을 가로막지 않게 합니다.
        with guard:
            if not initial and key in active:
                raise HTTPException(409, "이미 실행 중입니다.")
            events = store.events(key)
            if not events:
                raise HTTPException(404, "실행을 찾을 수 없습니다.")
            state = replay(events).state
            if action == "discard":
                if state == RunState.MERGING:
                    message = (
                        "원본에 합치던 작업은 버릴 수 없습니다. "
                        "이어서 하기를 눌러 주세요."
                    )
                    raise HTTPException(409, message)
                if not stopped(store, events, state) or store.run(key)["finished_at"]:
                    raise HTTPException(409, "멈춘 작업만 버릴 수 있습니다.")
            if initial and state != RunState.CREATED:
                raise HTTPException(409, "이미 시작한 작업입니다.")
            if is_terminal(state) or (
                action in {"approve", "reject", "revise"}
                and state != RunState.AWAITING_APPROVAL
            ):
                raise HTTPException(409, "현재 상태에서는 요청을 처리할 수 없습니다.")
            if action == "resume" and any(
                parent != RunState.SUCCEEDED
                for parent in dependency_states(store, events).values()
            ):
                raise HTTPException(409, WAIT_FOR_MERGE)
            active.add(key)
            if action == "discard":
                # 정리 중 상세 조회가 멈춘 작업을 실행 중으로 표시하지 않게 합니다.
                discarding.add(key)
        try:
            yield events[0]["payload"].get("plan_id")
        finally:
            with guard:
                interrupting.discard(key)
                discarding.discard(key)
                active.remove(key)
                if pending := stops.pop(key, None):
                    state = replay(store.events(key)).state
                    pending.set_result(Result(id=key, state=state))

    @contextmanager
    def slot(plan_id, check_running):
        if not plan_id:
            yield
            return
        with guard:
            limit = limits.setdefault(plan_id, Semaphore(2))
        while not limit.acquire(timeout=0.1):
            check_running()
        try:
            yield
        finally:
            limit.release()

    def chat_folder(value: str) -> Path:
        folder = Path(value)
        if not folder.is_absolute():
            raise HTTPException(422, "대화 폴더의 절대 경로를 입력해 주세요.")
        try:
            folder = folder.resolve(strict=True)
            if folder.is_dir():
                return folder
        except (OSError, ValueError, RuntimeError):
            pass
        raise HTTPException(422, "접근할 수 있는 기존 폴더를 선택해 주세요.")

    def check_subscription(kind: billing.AgentName, repo: Path | None) -> None:
        try:
            if repo is None:
                auth = billing.check_auth(kind)
            else:
                auth = billing.check_auth(kind, repo)
            billing.require_subscription(auth)
        except billing.BillingError as exc:
            raise HTTPException(409, str(exc)) from exc

    def project_repo(value: str) -> Path:
        repo = chat_folder(value)
        try:
            root = git(repo, "rev-parse", "--show-toplevel").rstrip("\n")
        except GitError:
            root = ""
        if not root or Path(root).resolve() != repo:
            raise HTTPException(422, "작업을 맡기려면 Git 저장소 폴더를 골라 주세요.")
        return repo

    workspace.register(app, path, project_repo)

    @app.get("/api/project-tests")
    def get_project_tests(repo: str) -> ProjectTests:
        root = project_repo(repo)
        with closing(EventStore(path)) as store:
            return project_settings(root, store.project_tests(root))

    @app.post("/api/project-tests")
    def save_project_tests(body: ProjectTestsRequest) -> ProjectTests:
        root = project_repo(body.repo)
        if body.command is None and body.setup is not None:
            raise HTTPException(422, "테스트 없이 준비 명령만 저장할 수 없습니다.")
        command = parse_command(body.command)
        setup = parse_command(body.setup)
        with closing(EventStore(path)) as store:
            store.save_project_tests(root, command, setup)
        return project_settings(root, (command, setup))

    def resolve(
        body: StartRequest,
        settings: dict[Path, Tests | None] | None = None,
        checked: set[tuple[billing.AgentName, Path]] | None = None,
    ) -> Workflow:
        try:
            if body.workflow_path is None:
                if not body.repo or not body.task:
                    raise HTTPException(422, "작업 폴더와 지시문이 필요합니다.")
                repo = project_repo(body.repo)
                if settings is None:
                    settings = {}
                if repo not in settings:
                    with closing(EventStore(path)) as store:
                        saved = store.project_tests(repo)
                    if saved is None:
                        raise HTTPException(409, "테스트 명령을 먼저 정해 주세요.")
                    command, setup = saved
                    settings[repo] = (
                        Tests(command=command, setup=setup, timeout_seconds=600)
                        if command
                        else None
                    )
                workflow = Workflow(
                    name="대화 작업",
                    repo=repo,
                    task=body.task,
                    tests=settings[repo],
                    instructions=body.instructions,
                )
            else:
                workflow = load_workflow(Path(body.workflow_path))
                if body.repo is not None and chat_folder(body.repo) != workflow.repo:
                    raise HTTPException(422, "순서표의 저장소가 대화 폴더와 다릅니다.")
            if body.agent is not None:
                workflow = workflow.with_agent(body.agent)
            if body.reviewer is not None:
                workflow.review = Review(kind="agent", agent=body.reviewer)
            if body.task is not None:
                data = workflow.model_dump()
                data["task"] = body.task
                data["title"] = body.title
                data["branch"] = body.branch
                workflow = Workflow.model_validate(data)
        except (OSError, ValueError) as exc:
            raise HTTPException(422, "순서표 경로와 내용을 확인해 주세요.") from exc
        if workflow.billing is billing.BillingMode.SUBSCRIPTION:
            if checked is None:
                checked = set()
            reviewer = (
                workflow.review.agent if workflow.review.kind == "agent" else None
            )
            for choice in (workflow.agent, reviewer):
                if choice and (choice.kind, workflow.repo) not in checked:
                    check_subscription(choice.kind, workflow.repo)
                    checked.add((choice.kind, workflow.repo))
        return workflow

    @app.post("/api/chat/compact")
    def compact(body: ChatRequest) -> CompactReply:
        repo = chat_folder(body.repo) if body.repo is not None else None
        check_subscription(body.lead.kind, repo)
        try:
            workspace = lead.chat_workspace(path, body.chat_id)
            return lead.compact(body.lead, body.messages, workspace=workspace)
        except lead.LeadError as exc:
            raise HTTPException(409, str(exc)) from exc

    @app.post("/api/chat")
    def chat(body: ChatRequest) -> ChatReply:
        repo = chat_folder(body.repo) if body.repo is not None else None
        check_subscription(body.lead.kind, repo)
        try:
            workspace = lead.chat_workspace(path, body.chat_id)
            return lead.propose(
                repo,
                body.lead,
                body.messages,
                workspace=workspace,
                instructions=body.instructions,
                templates=body.templates,
                skills=body.skills,
            )
        except lead.LeadError as exc:
            raise HTTPException(409, str(exc)) from exc

    def register(workflows: list[Workflow]) -> list[str]:
        with closing(EventStore(path)) as store, guard:
            keys = [
                store.start_run(
                    flow.task,
                    flow.repo,
                    workflow=flow.model_dump(mode="json"),
                )
                for flow in workflows
            ]
            active.update(keys)
            return keys

    def prepare_plan(body: PlanRequest) -> dict[str, str]:
        settings: dict[Path, Tests | None] = {}
        checked: set[tuple[billing.AgentName, Path]] = set()
        workflows = {
            item.id: resolve(
                StartRequest(
                    workflow_path=body.workflow_path,
                    repo=body.repo,
                    task=item.task,
                    instructions=item.instructions,
                    title=item.title,
                    branch=item.branch or normalize_branch(f"feature/{item.id}"),
                    agent=item.agent,
                    reviewer=item.reviewer,
                ),
                settings,
                checked,
            )
            for item in body.tasks
        }
        parents = {item.id: item.depends_on for item in body.tasks}
        configs = {k: flow.model_dump(mode="json") for k, flow in workflows.items()}
        with closing(EventStore(path)) as store, guard:
            keys = store.start_plan(configs, parents)
            active.update(key for name, key in keys.items() if not parents[name])
        return keys

    def execute(
        loop: asyncio.AbstractEventLoop,
        key: str,
        action: str,
        reason: str = "",
        initial: bool = False,
        accepted: asyncio.Future | None = None,
    ) -> Result:
        def check_running():
            # 자식이 먼저 끝나도 메인 루프가 같은 그룹의 종료 신호를 처리할 기회를 줍니다.
            if not app.state.stopping:
                ready = Event()
                loop.call_soon_threadsafe(ready.set)
                ready.wait()
            with guard:
                if app.state.stopping or key in stops:
                    raise InterruptedError

        processed = False
        try:
            with (
                closing(EventStore(path)) as store,
                reserve(store, key, action, initial) as plan_id,
            ):
                if action == "discard":
                    try:
                        discard_job(store, key)
                    except (OSError, RuntimeError, ValueError) as exc:
                        message = (
                            "작업 폴더를 정리하지 못했습니다. "
                            "잠시 후 다시 시도해 주세요."
                        )
                        raise HTTPException(409, message) from exc
                    processed = True
                    return Result(id=key, state=RunState.REJECTED)
                if action == "revise":
                    assert accepted is not None
                    try:
                        WorkflowRun.open(store, key).revise(reason)
                    except ValueError as exc:
                        raise HTTPException(409, str(exc)) from exc
                    except (OSError, RuntimeError) as exc:
                        raise HTTPException(409, "작업 폴더를 확인해 주세요.") from exc
                    # 같은 예약 안에서 기록만 먼저 알리고 실행 슬롯을 기다립니다.
                    result = Result(id=key, state=RunState.IMPLEMENTING)
                    loop.call_soon_threadsafe(accepted.set_result, result)
                    action, reason = "resume", ""
                processed = True
                try:
                    with slot(plan_id if action == "resume" else None, check_running):
                        check_running()
                        if runner is run_workflow:
                            run_workflow(
                                store, key, action, reason, check_running=check_running
                            )
                        else:
                            runner(store, key, action, reason)
                except Exception as exc:
                    events = store.events(key)
                    snap = replay(events)
                    with guard:
                        requested = key in stops
                    if requested and isinstance(exc, InterruptedError):
                        if snap.state in STOPPABLE:
                            interrupt(store, key, "사용자가 멈췄습니다.")
                        return Result(id=key, state=snap.state)
                    if app.state.stopping:
                        if not is_terminal(snap.state):
                            interrupt(store, key, "앱이 종료되어 멈췄습니다.")
                        return Result(id=key, state=snap.state)
                    if snap.revising or snap.state is RunState.REVIEWING:
                        error = WorkflowRun.open(store, key).failure()
                        recoverable = error in {None, RUN_TIMEOUT}
                        reason = "의견을 반영하는 중 실행이 중단됐습니다."
                        if isinstance(exc, billing.BillingError):
                            reason = str(exc)
                        target = (
                            RunState.AWAITING_APPROVAL
                            if recoverable
                            else RunState.FAILED
                        )
                        payload = {
                            "from": snap.state.value,
                            "to": target.value,
                            "reason": error or reason,
                        }
                        if snap.state is RunState.REVIEWING:
                            payload["review"] = "unfinished"
                            payload["reason"] = error or "검토 실행 오류"
                        elif recoverable:
                            payload["revision_failed"] = True
                        store.append_events(
                            key, [("state_changed", payload)], len(events)
                        )
                        if not recoverable:
                            store.finish_run(key, target.value)
                        return Result(id=key, state=target)
                    if isinstance(exc, billing.BillingError):
                        raise HTTPException(409, str(exc)) from exc
                    # 예외에 명령 인자나 경로가 포함될 수 있어 공개 메시지만 기록합니다.
                    current = detail(store, key)
                    if any(e.type == "worktree_created" for e in current.events):
                        # 재개 가능한 작업 트리와 마지막 완료 단계는 보존합니다.
                        interrupt(store, key, "실행 처리 실패")
                    elif not is_terminal(current.state):
                        store.append(
                            key,
                            "state_changed",
                            {
                                "from": current.state.value,
                                "to": "failed",
                                "reason": "실행 처리 실패",
                            },
                        )
                        store.finish_run(key, "failed")
                    raise HTTPException(409, "실행 처리에 실패했습니다.") from exc
                return Result(id=key, state=detail(store, key).state)
        finally:
            if initial and not processed:
                with guard:
                    active.discard(key)
            if processed and not app.state.stopping:
                for child in release_dependents(key):
                    loop.call_soon_threadsafe(start_background, child)

    def start_background(key):
        schedule(background(key))

    async def process(key, action, reason="", initial=False):
        return await asyncio.to_thread(
            execute, asyncio.get_running_loop(), key, action, reason, initial
        )

    async def background(key):
        try:
            await process(key, "resume", initial=True)
        except (HTTPException, sqlite3.Error):
            return

    async def run_plan(specs: list[scheduler.TaskSpec], keys: dict[str, str]):
        loop = asyncio.get_running_loop()

        def run_task(spec: scheduler.TaskSpec) -> scheduler.TaskResult:
            try:
                result = execute(loop, keys[spec.id], "resume", initial=True)
            except (HTTPException, sqlite3.Error):
                return scheduler.TaskResult(scheduler.TaskOutcome.FAILED)
            return task_result(result.state)

        plan = await scheduler.run_plan(specs, run_task, max_parallel=2)
        with guard:
            # 이미 끝난 실행은 사람이 다시 예약했을 수 있어 미배정분만 해제합니다.
            for name, status in plan.statuses.items():
                if status in {
                    scheduler.TaskStatus.PENDING,
                    scheduler.TaskStatus.SKIPPED,
                }:
                    active.discard(keys[name])

    def schedule(work):
        task = asyncio.create_task(work)
        tasks.add(task)
        task.add_done_callback(tasks.discard)
        return task

    @app.post("/api/plans")
    async def start_plan(body: PlanRequest) -> PlanStarted:
        specs = [
            scheduler.TaskSpec(item.id, item.task, tuple(item.depends_on))
            for item in body.tasks
        ]
        try:
            scheduler.validate_plan(specs)
        except ValueError as exc:
            raise HTTPException(422, "작업 ID와 선행 관계를 확인해 주세요.") from exc
        keys = await asyncio.to_thread(prepare_plan, body)
        schedule(run_plan([spec for spec in specs if not spec.depends_on], keys))
        return PlanStarted(
            runs=[PlanRun(id=name, run_id=key) for name, key in keys.items()],
        )

    @app.post("/api/runs")
    async def start(body: StartRequest) -> Result:
        (key,) = await asyncio.to_thread(lambda: register([resolve(body)]))
        schedule(background(key))
        return Result(id=key, state=RunState.CREATED)

    async def revise_background(key: str, feedback: str, accepted: asyncio.Future):
        try:
            await asyncio.to_thread(
                execute,
                asyncio.get_running_loop(),
                key,
                "revise",
                feedback,
                accepted=accepted,
            )
        except (HTTPException, sqlite3.Error):
            if not accepted.done():
                raise

    @app.post("/api/runs/{key}/revise")
    async def revise(key: str, body: ReviseRequest) -> Result:
        accepted = asyncio.get_running_loop().create_future()
        task = schedule(revise_background(key, body.feedback, accepted))
        # 요청이 취소돼도 접수 신호와 실행은 취소하지 않습니다.
        await asyncio.wait((accepted, task), return_when=asyncio.FIRST_COMPLETED)
        if accepted.done():
            return accepted.result()
        task.result()
        raise RuntimeError("의견 접수 전에 실행이 종료됐습니다.")

    @app.post("/api/runs/{key}/approve")
    async def approve(key: str) -> Result:
        return await process(key, "approve")

    @app.post("/api/runs/{key}/reject")
    async def reject(key: str, body: RejectRequest) -> Result:
        return await process(key, "reject", body.reason)

    def request_stop(key: str) -> Future[Result]:
        with closing(EventStore(path)) as store, guard:
            events = store.events(key)
            if not events:
                raise HTTPException(404, "실행을 찾을 수 없습니다.")
            state = replay(events).state
            if state == RunState.MERGING:
                raise HTTPException(409, "원본에 합치는 중에는 멈출 수 없습니다.")
            if state == RunState.AWAITING_APPROVAL:
                raise HTTPException(409, "이미 승인을 기다리고 있습니다.")
            if is_terminal(state):
                raise HTTPException(409, "이미 끝난 작업입니다.")
            if state not in STOPPABLE:
                raise HTTPException(409, "아직 작업을 시작하지 않았습니다.")
            if key not in active or key in discarding:
                raise HTTPException(409, "현재 실행 중인 작업이 아닙니다.")
            return stops.setdefault(key, Future())

    @app.post("/api/runs/{key}/stop")
    async def stop(key: str) -> Result:
        # 한 요청이 끊어져도 같은 예약을 기다리는 다른 요청은 유지합니다.
        try:
            async with asyncio.timeout(STOP_TIMEOUT_SECONDS):
                # 실행 자리를 기다리는 작업이 실행용 스레드를 모두 써도 접수합니다.
                pending = await run_in_threadpool(request_stop, key)
                return await asyncio.shield(asyncio.wrap_future(pending))
        except TimeoutError as exc:
            message = "아직 멈추는 중입니다. 잠시 후 확인해 주세요."
            raise HTTPException(409, message) from exc

    @app.post("/api/runs/{key}/discard")
    async def discard(key: str) -> Result:
        loop = asyncio.get_running_loop()
        return await run_in_threadpool(execute, loop, key, "discard")

    @app.post("/api/runs/{key}/resume")
    async def resume(key: str) -> Result:
        return await process(key, "resume")

    @app.websocket("/ws")
    async def stream(ws: WebSocket):
        if not auth.allowed(ws, origins):
            await ws.send_denial_response(
                auth.error(403, "허용되지 않은 Origin입니다.")
            )
            return
        try:
            cursor = await asyncio.to_thread(last_id, path)
            if await auth.authenticate(ws, token):
                await subscriptions(ws, path, cursor)
        except WebSocketDisconnect:
            return

    return app


def last_id(path: Path) -> int:
    with closing(EventStore(path)) as store:
        row = store.conn.execute("SELECT COALESCE(MAX(id),0) FROM events").fetchone()
        return row[0]


def poll(path: Path, sub: Subscribe, cursor: int):
    with closing(sqlite3.connect(path)) as conn:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM events WHERE id > ? AND (? IS NULL OR run_id=?) AND seq > ? ORDER BY id LIMIT 128",
            (cursor, sub.run_id, sub.run_id, sub.after_seq or 0),
        )
        return [dict(row) for row in rows]


async def subscriptions(ws: WebSocket, path: Path, cursor: int):
    sub = None
    while True:
        try:
            message = await asyncio.wait_for(
                ws.receive(), timeout=0.15 if sub else None
            )
            if message["type"] == "websocket.disconnect":
                return
            sub = Subscribe.model_validate_json(message.get("text") or "")
            if sub.after_seq is not None:
                cursor = 0
        except TimeoutError:
            pass
        except ValueError:
            await ws.close(code=4400)
            return
        for row in await asyncio.to_thread(poll, path, sub, cursor):
            cursor = row.pop("id")
            key = row.pop("run_id")
            row["payload"] = json.loads(row["payload"])
            packet = Notification(type="event", run_id=key, event=row)
            await ws.send_text(packet.model_dump_json())
