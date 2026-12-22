import asyncio
import json
import sqlite3
from collections.abc import Callable
from contextlib import asynccontextmanager, closing
from pathlib import Path
from threading import Lock

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from starlette.exceptions import HTTPException as StarletteError

from .. import billing
from ..git import GitError
from ..replay import replay
from ..state import RunState, is_terminal
from ..store import EventStore
from ..wiring import WorkflowRun
from ..workflow import Workflow, load_workflow
from . import auth
from .models import (
    Detail,
    Diff,
    Notification,
    RejectRequest,
    Result,
    RunList,
    StartRequest,
    Subscribe,
)

Runner = Callable[[EventStore, str, str, str], None]


def run_workflow(store: EventStore, key: str, action: str, reason: str):
    events = store.events(key)
    if any(e["type"] == "worktree_created" for e in events):
        job = WorkflowRun.open(store, key)
    else:
        config = next(
            (
                e["payload"]["workflow"]
                for e in events
                if e["type"] == "workflow_loaded"
            ),
            None,
        )
        if config is None:
            raise ValueError("순서표가 없습니다.")
        job = WorkflowRun.start(store, Workflow.model_validate(config), run_id=key)
    job.execute(action, reason)


def detail(store: EventStore, key: str) -> Detail:
    with store.conn:
        store.conn.execute("BEGIN")
        row = store.run(key)
        if row is None:
            raise HTTPException(404, "실행을 찾을 수 없습니다.")
        events = store.events(key)
    snap = replay(events)
    return Detail(run=row, state=snap.state, attempt=snap.attempt, events=events)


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
    guard = Lock()
    tasks = set()

    @asynccontextmanager
    async def lifespan(_app):
        await asyncio.to_thread(lambda: EventStore(path).close())
        try:
            yield
        finally:
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)

    app = FastAPI(
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )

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

    @app.get("/api/status")
    def status() -> billing.Status:
        return billing.status()

    @app.get("/api/runs")
    def runs() -> RunList:
        with closing(EventStore(path)) as store:
            rows = store.conn.execute("SELECT * FROM runs ORDER BY created_at DESC, id")
            return RunList([dict(row) for row in rows])

    @app.get("/api/runs/{key}")
    def get_run(key: str) -> Detail:
        with closing(EventStore(path)) as store:
            return detail(store, key)

    @app.get("/api/runs/{key}/diff")
    def diff(key: str) -> Diff:
        with closing(EventStore(path)) as store:
            if detail(store, key).state != RunState.AWAITING_APPROVAL:
                raise HTTPException(409, "승인 대기 중에만 조회할 수 있습니다.")
            try:
                return Diff(diff=WorkflowRun.open(store, key).diff())
            except (ValueError, GitError, OSError) as exc:
                raise HTTPException(409, "변경 내용을 조회할 수 없습니다.") from exc

    def reserve(key):
        with guard:
            if key in active:
                raise HTTPException(409, "이미 실행 중입니다.")
            active.add(key)

    def prepare(body: StartRequest) -> str:
        try:
            workflow = load_workflow(Path(body.workflow_path))
        except (OSError, ValueError) as exc:
            raise HTTPException(422, "순서표 경로와 내용을 확인해 주세요.") from exc
        if workflow.billing is billing.BillingMode.SUBSCRIPTION:
            try:
                billing.require_subscription(
                    billing.check_auth(workflow.agent.kind, workflow.repo)
                )
            except billing.BillingError as exc:
                raise HTTPException(409, str(exc)) from exc
        with closing(EventStore(path)) as store, guard:
            key = store.start_run(
                workflow.task, workflow.repo, workflow=workflow.model_dump(mode="json")
            )
            active.add(key)
            return key

    def execute(
        key: str, action: str, reason: str = "", initial: bool = False
    ) -> Result:
        if not initial:
            reserve(key)
        try:
            with closing(EventStore(path)) as store:
                state = detail(store, key).state
                if is_terminal(state) or (
                    action in {"approve", "reject"}
                    and state != RunState.AWAITING_APPROVAL
                ):
                    raise HTTPException(
                        409, "현재 상태에서는 요청을 처리할 수 없습니다."
                    )
                try:
                    runner(store, key, action, reason)
                except billing.BillingError as exc:
                    raise HTTPException(409, str(exc)) from exc
                except Exception as exc:
                    # 예외에 명령 인자나 경로가 포함될 수 있어 공개 메시지만 기록합니다.
                    current = detail(store, key)
                    if any(e.type == "worktree_created" for e in current.events):
                        # 재개 가능한 작업 트리와 마지막 완료 단계는 보존합니다.
                        store.append(
                            key, "run_interrupted", {"reason": "실행 처리 실패"}
                        )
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
            with guard:
                active.remove(key)

    async def background(key):
        try:
            await asyncio.to_thread(execute, key, "resume", initial=True)
        except (HTTPException, sqlite3.Error):
            return

    @app.post("/api/runs")
    async def start(body: StartRequest) -> Result:
        key = await asyncio.to_thread(prepare, body)
        task = asyncio.create_task(background(key))
        tasks.add(task)
        task.add_done_callback(tasks.discard)
        return Result(id=key, state=RunState.CREATED)

    @app.post("/api/runs/{key}/approve")
    async def approve(key: str) -> Result:
        return await asyncio.to_thread(execute, key, "approve")

    @app.post("/api/runs/{key}/reject")
    async def reject(key: str, body: RejectRequest) -> Result:
        return await asyncio.to_thread(execute, key, "reject", body.reason)

    @app.post("/api/runs/{key}/resume")
    async def resume(key: str) -> Result:
        return await asyncio.to_thread(execute, key, "resume")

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
