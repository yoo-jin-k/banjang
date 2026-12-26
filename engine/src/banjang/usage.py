import json
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from heapq import nlargest
from http.client import HTTPException
from pathlib import Path
from threading import Lock
from time import monotonic
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .server.models import AgentUsage, Usage, UsageWindow

MAX_FILES = 12
TAIL_BYTES = 512 * 1024


def _result(agent, windows, detail="확인 불가"):
    return AgentUsage(
        agent=agent,
        ok=bool(windows),
        detail=None if windows else detail,
        windows=windows,
        checked_at=datetime.now(UTC),
    )


def _number(value):
    return type(value) in (float, int) and 0 <= value < float("inf")


def _time(value):
    try:
        if _number(value):
            return datetime.fromtimestamp(value, UTC)
        if isinstance(value, str):
            parsed = datetime.fromisoformat(value)
            if parsed.tzinfo:
                return parsed.astimezone(UTC)
    except (ValueError, OverflowError, OSError):
        pass
    return None


def _window(label, data, field, base=None):
    if not isinstance(data, dict):
        return None
    percent = data.get(field)
    if not _number(percent) or percent > 100:
        return None
    reset = _time(data.get("resets_at"))
    seconds = data.get("resets_in_seconds")
    if reset is None and base and _number(seconds):
        try:
            reset = base + timedelta(seconds=seconds)
        except OverflowError:
            pass
    return UsageWindow(label=label, used_percent=percent, resets_at=reset)


def _records(root):
    for path in root.rglob("*.jsonl"):
        try:
            if not path.is_symlink() and path.is_file():
                yield path.stat().st_mtime, path
        except OSError:
            continue


def _latest(path, modified):
    with path.open("rb") as stream:
        start = max(0, stream.seek(0, 2) - TAIL_BYTES)
        stream.seek(start)
        lines = stream.read(TAIL_BYTES).splitlines()
    for line in reversed(lines):
        if b'"rate_limits"' not in line:
            continue
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(event, dict):
            continue
        payload = event.get("payload", event)
        if not isinstance(payload, dict):
            continue
        limits = payload.get("rate_limits")
        if not isinstance(limits, dict):
            continue
        base = _time(event.get("timestamp")) or _time(modified)
        windows = []
        defaults = (("primary", 300), ("secondary", 10080))
        for key, minutes in defaults:
            data = limits.get(key)
            if not isinstance(data, dict):
                continue
            duration = data.get("window_minutes")
            if type(duration) is not int or duration <= 0:
                duration = minutes
            label = {300: "5시간", 10080: "주간"}.get(duration, f"{duration}분")
            if window := _window(label, data, "used_percent", base):
                windows.append(window)
        if windows:
            return base, windows
    return None


def codex_usage(root: Path | None = None):
    latest = None
    try:
        files = _records(root or Path.home() / ".codex" / "sessions")
        for modified, path in nlargest(MAX_FILES, files):
            try:
                record = _latest(path, modified)
            except OSError:
                continue
            if record and (not latest or record[0] > latest[0]):
                latest = record
    except OSError:
        pass
    return _result("codex", latest[1] if latest else [])


def _credentials():
    return subprocess.run(
        [
            "/usr/bin/security",
            "find-generic-password",
            "-s",
            "Claude Code-credentials",
            "-w",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=5,
        check=True,
    ).stdout


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _fetch(token):
    request = Request("https://api.anthropic.com/api/oauth/usage")
    request.add_unredirected_header("Authorization", f"Bearer {token}")
    request.add_header("anthropic-beta", "oauth-2025-04-20")
    try:
        with build_opener(_NoRedirect()).open(request, timeout=5) as response:
            return response.status, json.loads(response.read(262144))
    except HTTPError as error:
        error.close()
        return error.code, None


def claude_usage(read=_credentials, fetch=_fetch):
    if sys.platform != "darwin":
        return _result("claude", [], "지원하지 않음")
    try:
        token = json.loads(read())["claudeAiOauth"]["accessToken"]
        if not isinstance(token, str) or not token.strip() or not token.isprintable():
            return _result("claude", [], "로그인 정보를 찾을 수 없음")
    except (
        OSError,
        subprocess.SubprocessError,
        ValueError,
        KeyError,
        TypeError,
        RecursionError,
    ):
        return _result("claude", [], "로그인 정보를 찾을 수 없음")
    try:
        status, data = fetch(token)
        if status != 200:
            if type(status) is int and 100 <= status <= 599:
                return _result("claude", [], f"조회 실패(HTTP {status})")
            return _result("claude", [], "조회 실패")
        if not isinstance(data, dict):
            return _result("claude", [], "조회 실패")
        labels = {
            "five_hour": "5시간",
            "seven_day": "주간",
            "seven_day_opus": "주간 Opus",
            "seven_day_sonnet": "주간 Sonnet",
            "seven_day_oauth_apps": "주간 OAuth 앱",
            "seven_day_cowork": "주간 Cowork",
        }
        windows = [
            window
            for key, label in labels.items()
            if (window := _window(label, data.get(key), "utilization"))
        ]
        return _result("claude", windows)
    except (OSError, HTTPException, ValueError, RuntimeError):
        # 예외에 인증 정보나 원문이 포함될 수 있어 상세 내용을 전달하지 않습니다.
        return _result("claude", [], "조회 실패")


class UsageCache:
    def __init__(self):
        self.lock = Lock()
        self.value = None
        self.updated = 0.0

    def get(self, refresh=False) -> Usage:
        with self.lock:
            age = monotonic() - self.updated
            if self.value is None or age >= (10 if refresh else 60):
                self.value = Usage(agents=[claude_usage(), codex_usage()])
                self.updated = monotonic()
            return self.value
