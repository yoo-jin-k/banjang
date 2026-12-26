import asyncio
import os
import signal
import subprocess
import time
from threading import Event

from fastapi import APIRouter, HTTPException

from .. import billing
from ..billing import AgentName
from ..tools import find_tool
from .models import Login, LoginState

ARGS = {"claude": ["auth", "login", "--claudeai"], "codex": ["login"]}
MESSAGES = {
    "idle": "",
    "running": "로그인 중입니다. 열린 브라우저에서 로그인을 마쳐 주세요.",
    "succeeded": "구독 계정으로 연결했습니다.",
    "failed": "구독 로그인을 확인하지 못했습니다.",
    "timed_out": "로그인 시간이 지났습니다. 다시 시도해 주세요.",
    "cancelled": "로그인을 취소했습니다.",
}


def stop_group(process: subprocess.Popen):
    # 자식도 종료할 때까지 부모를 회수하지 않아 그룹 번호 재사용을 막습니다.
    try:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except PermissionError:
            # 종료 요청이 거부되면 유예 없이 강제 종료를 시도합니다.
            pass
        else:
            time.sleep(0.2)
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        # macOS에서는 회수 전인 부모만 남아도 권한 오류가 날 수 있습니다.
        if process.poll() is None:
            raise
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            return
        raise
    process.wait(timeout=1)


def run_login(agent: AgentName, stop: Event, timeout: float) -> LoginState:
    env = billing.agent_env()
    path = find_tool(agent, env)
    if not path or stop.is_set():
        return "failed"
    # 신호 전달 실패 시 문맥 관리자의 무기한 wait를 피합니다.
    process = subprocess.Popen(
        [path, *ARGS[agent]],
        env=env,
        start_new_session=True,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + timeout
        while process.poll() is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or stop.wait(min(0.05, remaining)):
                stop_group(process)
                return "cancelled" if stop.is_set() else "timed_out"
    finally:
        process.stdin.close()
    return "succeeded" if process.returncode == 0 else "failed"


class Logins:
    def __init__(self, timeout: float = 300):
        self.timeout = timeout
        self.locks = {name: asyncio.Lock() for name in ARGS}
        self.states: dict[str, LoginState] = {}
        self.jobs: dict[str, tuple[Event, asyncio.Task]] = {}
        self.checks: set[str] = set()
        self.router = APIRouter(prefix="/api/agents/{agent}/login")
        self.router.get("")(self.status)
        self.router.post("")(self.start)
        self.router.post("/cancel")(self.cancel)

    async def status(self, agent: AgentName) -> Login:
        state = self.states.get(agent, "idle")
        return Login(agent=agent, state=state, message=MESSAGES[state])

    async def start(self, agent: AgentName) -> Login:
        async with self.locks[agent]:
            if agent in self.jobs:
                return await self.status(agent)
            check = await asyncio.to_thread(billing.check_auth, agent)
            if check.method != "not_logged_in":
                raise HTTPException(409, "로그인 상태를 다시 확인해 주세요.")
            stop = Event()
            self.states[agent] = "running"
            self.jobs[agent] = stop, asyncio.create_task(self.finish(agent, stop))
            return await self.status(agent)

    async def finish(self, agent: AgentName, stop: Event):
        state: LoginState = "failed"
        try:
            state = await asyncio.to_thread(run_login, agent, stop, self.timeout)
            if state not in ("timed_out", "cancelled") and not stop.is_set():
                self.checks.add(agent)
                check = await asyncio.to_thread(billing.check_auth, agent)
                if check.method != "subscription":
                    state = "failed"
        except (OSError, subprocess.SubprocessError):
            state = "failed"
        except asyncio.CancelledError:
            state = "cancelled"
        finally:
            self.checks.discard(agent)
            self.states[agent] = "cancelled" if stop.is_set() else state
            del self.jobs[agent]

    async def cancel(self, agent: AgentName) -> Login:
        async with self.locks[agent]:
            if job := self.jobs.get(agent):
                stop, task = job
                self.stop(agent, stop, task)
                await asyncio.shield(task)
            return await self.status(agent)

    def stop(self, agent: str, stop: Event, task: asyncio.Task):
        stop.set()
        if agent in self.checks:
            task.cancel()

    async def close(self):
        jobs = self.jobs.copy()
        for agent, (stop, task) in jobs.items():
            self.stop(agent, stop, task)
        await asyncio.gather(*(task for _, task in jobs.values()))
