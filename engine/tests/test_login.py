import fcntl
import os
import signal
import sys
import time
from threading import Event
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from banjang import billing
from banjang.server import app, login

URL = "/api/agents/claude/login"
HEADERS = {"Authorization": "Bearer test"}


@pytest.fixture
def server(tmp_path, monkeypatch):
    tool = tmp_path / "fake"
    methods = ["not_logged_in"]

    def check(agent):
        return billing.AuthCheck(agent=agent, method=methods[-1], detail="")

    def configure(script, timeout=3):
        tool.write_text(f"#!{sys.executable}\n" + script)
        tool.chmod(0o700)
        monkeypatch.setattr(login, "find_tool", lambda agent, env: str(tool))
        monkeypatch.setattr(billing, "check_auth", check)
        monkeypatch.setattr(billing, "agent_env", lambda: {"HOME": str(tmp_path)})
        monkeypatch.setattr(app, "Logins", lambda: login.Logins(timeout))
        return TestClient(app.create_app(tmp_path / "db", "test"), headers=HEADERS)

    return configure, methods


def wait_for(condition, message=None):
    deadline = time.monotonic() + 4
    while not condition():
        assert time.monotonic() < deadline, message() if message else "대기 시간 초과"
        time.sleep(0.02)


@pytest.mark.parametrize(
    "agent, args, code, method, expected",
    [
        ("claude", "auth login --claudeai", 0, "subscription", "succeeded"),
        ("codex", "login", 0, "subscription", "succeeded"),
        ("codex", "login", 0, "not_logged_in", "failed"),
        ("codex", "login", 1, "subscription", "failed"),
    ],
)
def test_result(server, agent, args, code, method, expected, tmp_path):
    configure, methods = server
    url = f"/api/agents/{agent}/login"
    gate = tmp_path / "ready"
    script = f"""
import sys, time, pathlib
assert ' '.join(sys.argv[1:]) == {args!r}
for output in (sys.stdout, sys.stderr):
    print('private-code' * 100000, file=output)
while not pathlib.Path({str(gate)!r}).exists():
    time.sleep(0.01)
sys.exit({code})
"""
    with configure(script) as client:
        assert client.get(url).json()["state"] == "idle"
        assert client.post(url).json()["state"] == "running"
        methods.append(method)
        gate.touch()
        wait_for(
            lambda: client.get(url).json()["state"] != "running",
            lambda: client.get(url).json()["state"],
        )
        result = client.get(url)
        assert result.json()["state"] == expected
        assert set(result.json()) == {"agent", "state", "message"}
        assert "private-code" not in result.text
        assert client.post(url + "/cancel").json() == result.json()


@pytest.mark.parametrize("action", ["cancel", "timeout", "shutdown"])
def test_cleanup(server, action, tmp_path):
    configure, _ = server
    marker = tmp_path / "started"
    script = f"""
import os, signal, time, pathlib, sys
child = os.fork()
if child:
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        time.sleep(10)
    finally:
        os.waitpid(child, 0)
else:
    assert not sys.stdin.closed
    with pathlib.Path({str(marker)!r}).open('a') as out:
        print(os.getpid(), file=out)
    time.sleep(10)
"""
    with configure(script, 0.6 if action == "timeout" else 5) as client:
        assert client.post(URL).json()["state"] == "running"
        wait_for(lambda: marker.exists() and marker.read_text())
        assert client.post(URL).json()["state"] == "running"
        if action == "cancel":
            assert client.post(URL + "/cancel").json()["state"] == "cancelled"
        elif action == "timeout":
            wait_for(
                lambda: client.get(URL).json()["state"] == "timed_out",
                lambda: client.get(URL).json()["state"],
            )
    pid = int(marker.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_timeout_with_exited_group(monkeypatch):
    process = Mock(pid=123)
    process.poll.side_effect = [None, 0]
    monkeypatch.setattr(login, "find_tool", lambda *_: "fake")
    monkeypatch.setattr(billing, "agent_env", dict)
    monkeypatch.setattr(login.subprocess, "Popen", Mock(return_value=process))
    signals = []

    def send(pid, sig):
        assert pid == process.pid
        signals.append(sig)
        if sig == signal.SIGKILL:
            assert process.poll.call_count == 1
            raise PermissionError
        if sig == 0:
            assert process.poll.call_count == 2
            raise ProcessLookupError

    monkeypatch.setattr(os, "killpg", send)
    assert login.run_login("claude", Event(), 0) == "timed_out"
    assert signals == [signal.SIGTERM, signal.SIGKILL, 0]


@pytest.mark.parametrize("parent_status", [None, 0])
def test_permission_denied_with_live_group(monkeypatch, parent_status):
    process = Mock(pid=123)
    process.poll.return_value = parent_status
    monkeypatch.setattr(os, "killpg", Mock(side_effect=PermissionError))
    with pytest.raises(PermissionError):
        login.stop_group(process)
    process.wait.assert_not_called()


def test_child_ignores_term(server, tmp_path):
    configure, _ = server
    marker = tmp_path / "child"
    script = f"""
import fcntl, os, pathlib, signal, time
if not os.fork():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    lock = pathlib.Path({str(marker)!r}).open("w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    print("ready", file=lock, flush=True)
time.sleep(10)
"""
    with configure(script, 5) as client:
        assert client.post(URL).json()["state"] == "running"
        wait_for(lambda: marker.exists() and marker.read_text())
        assert client.post(URL + "/cancel").json()["state"] == "cancelled"

    # 고아 프로세스는 종료 뒤에도 PID가 잠시 남을 수 있어 잠금 해제로 확인합니다.
    def released(lock):
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        return True

    with marker.open() as lock:
        wait_for(lambda: released(lock))


def test_reject(server):
    configure, methods = server
    with configure("raise AssertionError") as client:
        client.headers.clear()
        assert client.post(URL).status_code == 401
        client.headers.update(HEADERS)
        blocked = client.post(URL, headers={"Origin": "https://bad.test"})
        assert blocked.status_code == 403
        assert client.post("/api/agents/other/login").status_code == 422
        for method in ("subscription", "unknown", "api_key", "not_installed"):
            methods.append(method)
            assert client.post(URL).status_code == 409
            assert client.get(URL).json()["state"] == "idle"
