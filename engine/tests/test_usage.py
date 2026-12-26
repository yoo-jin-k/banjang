import json
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from banjang import usage
from banjang.server.app import create_app


def test_codex_records(tmp_path):
    folder = tmp_path / "nested"
    folder.mkdir()
    path = folder / "log.jsonl"
    event = {
        "timestamp": "2026-01-01T00:00:00Z",
        "payload": {
            "type": "token_count",
            "rate_limits": {
                "primary": {"used_percent": 0, "window_minutes": 300, "resets_at": 100},
                "secondary": {"used_percent": 81.5, "resets_in_seconds": 60},
            },
        },
    }
    path.write_text(
        '{"rate_limits":{"primary":{"used_percent":1}}}\n'
        + json.dumps(event)
        + '\n{"payload":[]}\ninvalid "rate_limits"'
    )
    result = usage.codex_usage(tmp_path)
    assert result.ok
    short, week = result.windows
    assert short.label == "5시간" and short.used_percent == 0
    assert short.resets_at.timestamp() == 100
    assert week.label == "주간" and week.used_percent == 81.5
    assert week.resets_at.isoformat() == "2026-01-01T00:01:00+00:00"


def test_codex_unavailable(tmp_path):
    assert not usage.codex_usage(tmp_path).ok
    path = tmp_path / "session.jsonl"
    path.write_text('{"rate_limits":{"primary":[],"secondary":{"used_percent":true}}}')
    assert not usage.codex_usage(tmp_path).ok
    path.write_text(
        '{"rate_limits":{"primary":{"used_percent":1}}}\n' + "x" * usage.TAIL_BYTES
    )
    assert not usage.codex_usage(tmp_path).ok


@pytest.fixture
def credentials(monkeypatch):
    monkeypatch.setattr(usage.sys, "platform", "darwin")
    return Mock(return_value='{"claudeAiOauth":{"accessToken":"fake-secret"}}')


def test_claude_windows(credentials):
    data = {
        "five_hour": {"utilization": 78.2, "resets_at": "2026-01-01T00:00:00Z"},
        "seven_day": {"utilization": 100},
        "seven_day_opus": {"utilization": 25, "resets_at": "invalid"},
        "seven_day_sonnet": {"utilization": "fake-secret"},
        "seven_day_cowork": {},
    }
    fetch = Mock(return_value=(200, data))
    result = usage.claude_usage(credentials, fetch)
    fetch.assert_called_once_with("fake-secret")
    assert "fake-secret" not in result.model_dump_json()
    short, week, opus = result.windows
    assert short.used_percent == 78.2 and short.resets_at.year == 2026
    assert week.used_percent == 100 and week.resets_at is None
    assert opus.label == "주간 Opus" and opus.resets_at is None
    assert not usage.claude_usage(credentials, Mock(return_value=(200, {}))).ok


def test_claude_failures(credentials):
    fetch = Mock(return_value=(401, "fake-secret"))
    assert usage.claude_usage(credentials, fetch).detail == "조회 실패(HTTP 401)"
    fetch.side_effect = RuntimeError("fake-secret")
    result = usage.claude_usage(credentials, fetch)
    assert result.detail == "조회 실패"
    assert "fake-secret" not in result.model_dump_json()
    credentials.side_effect = ValueError("fake-secret")
    result = usage.claude_usage(credentials, fetch)
    assert result.detail == "로그인 정보를 찾을 수 없음"
    assert "fake-secret" not in result.model_dump_json()
    assert fetch.call_count == 2


def test_unsupported(monkeypatch):
    monkeypatch.setattr(usage.sys, "platform", "linux")
    read = Mock()
    assert usage.claude_usage(read, Mock()).detail == "지원하지 않음"
    read.assert_not_called()


def test_usage_route(tmp_path, monkeypatch):
    clock = Mock(return_value=0)
    monkeypatch.setattr(usage, "monotonic", clock)
    lookup = Mock(return_value=usage._result("claude", []))
    monkeypatch.setattr(usage, "claude_usage", lookup)
    local = Mock(return_value=usage._result("codex", []))
    monkeypatch.setattr(usage, "codex_usage", local)
    with TestClient(create_app(tmp_path / "db", "test")) as client:
        url = "/api/usage"
        assert client.get(url).status_code == 401
        client.headers["Authorization"] = "Bearer test"
        denied = client.get(url, headers={"Origin": "https://example.com"})
        assert denied.status_code == 403
        lookup.assert_not_called()
        client.headers["Origin"] = "app://banjang"
        assert len(client.get(url).json()["agents"]) == 2
        for now, refresh, count in [(9, 1, 1), (10, 1, 2), (69, 0, 2), (70, 0, 3)]:
            clock.return_value = now
            assert client.get(url, params={"refresh": refresh}).status_code == 200
            assert lookup.call_count == count


def test_request_contract(credentials, monkeypatch):
    from unittest.mock import MagicMock

    opener = MagicMock()
    response = opener.open.return_value.__enter__.return_value
    response.status = 200
    response.read.return_value = b'{"five_hour":{"utilization":12}}'
    monkeypatch.setattr(usage, "build_opener", Mock(return_value=opener))
    result = usage.claude_usage(credentials)
    assert result.ok
    request = opener.open.call_args.args[0]
    assert request.full_url == "https://api.anthropic.com/api/oauth/usage"
    assert request.get_method() == "GET"
    assert request.get_header("Authorization") == "Bearer fake-secret"
    assert request.get_header("Anthropic-beta") == "oauth-2025-04-20"
    assert opener.open.call_args.kwargs["timeout"] == 5
