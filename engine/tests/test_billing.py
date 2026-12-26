import json
from contextlib import closing
from subprocess import CompletedProcess

import pytest
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from banjang import billing, tools
from banjang.adapters.claude import agent_env, parse_agent_output
from banjang.billing import BillingError, BillingMode, parse_status
from banjang.cli import app
from banjang.runner import CommandResult
from banjang.server.app import create_app
from banjang.state import RunState
from banjang.store import EventStore
from banjang.wiring import WorkflowRun
from banjang.workflow import load_workflow


def test_environment(monkeypatch):
    base = dict.fromkeys(billing.KEY_NAMES, "private-marker")
    base["PATH"] = "keep"
    assert billing.subscription_env(base) == {"PATH": "keep"}
    for name in (
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
    ):
        assert name in base
        monkeypatch.setenv(name, "private-marker")
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", "private-marker")
    assert billing.KEY_NAMES.isdisjoint(agent_env())
    assert "CLAUDE_CODE_SESSION_ID" not in agent_env()
    explicit = agent_env(BillingMode.API_KEY)
    assert "ANTHROPIC_API_KEY" in explicit and "CLAUDE_CODE_SESSION_ID" not in explicit


@pytest.mark.parametrize(
    "agent,out,err,code,expected",
    [
        ("claude", '{"loggedIn":true,"authMethod":"claude.ai"}', "", 0, "subscription"),
        ("claude", '{"loggedIn":true,"authMethod":"api_key"}', "", 0, "api_key"),
        ("claude", '{"loggedIn":false}', "", 1, "not_logged_in"),
        ("claude", '{"loggedIn":true}', "", 0, "unknown"),
        ("claude", "private-marker", "", 1, "unknown"),
        ("codex", "", "Logged in using ChatGPT", 0, "subscription"),
        ("codex", "Logged in using an API key - private-marker", "", 0, "api_key"),
        ("codex", "", "Not logged in", 1, "not_logged_in"),
        ("codex", "", "Logged in using ChatGPT", 1, "unknown"),
    ],
)
def test_parse(agent, out, err, code, expected):
    assert parse_status(agent, out, err, code) == expected


def test_missing(monkeypatch):
    monkeypatch.setattr(billing, "find_tool", lambda name, env: "/bin/claude")

    def missing(*args, **kwargs):
        raise FileNotFoundError("private-marker")

    monkeypatch.setattr(billing, "run_status", missing)
    check = billing.check_auth("claude")
    assert check.method == "not_installed"
    assert "private-marker" not in check.model_dump_json()
    with pytest.raises(BillingError) as exc:
        billing.require_subscription(check)
    assert "private-marker" not in str(exc.value)


def test_doctor_and_status(tmp_path, monkeypatch):
    monkeypatch.setattr(billing, "find_tool", lambda name, env: f"/bin/{name}")

    def fake(args, **kwargs):
        assert billing.KEY_NAMES.isdisjoint(kwargs["env"])
        if args == ["/bin/claude", "auth", "status", "--json"]:
            return CompletedProcess(args, 0, "private-marker", "")
        assert args == ["/bin/codex", "login", "status"]
        message = "Logged in using an API key - private-marker"
        return CompletedProcess(args, 0, "", message)

    monkeypatch.setattr(billing, "run_status", fake)
    result = CliRunner().invoke(app, ["doctor"])
    assert result.exit_code == 0 and "private-marker" not in result.output
    with TestClient(create_app(tmp_path / "db", "test")) as client:
        assert client.get("/api/status").status_code == 401
        headers = {"Authorization": "Bearer test"}
        response = client.get("/api/status", headers=headers)
        assert response.status_code == 200
        data = response.json()
        assert data == json.loads(result.output)
        assert data["billing_mode"] == "subscription"
        assert [item["method"] for item in data["agents"]] == ["unknown", "api_key"]


@pytest.mark.parametrize("method", ["api_key", "not_logged_in", "unknown"])
def test_preflight(tmp_path, flow, monkeypatch, method):
    def fake(agent, cwd):
        return billing.AuthCheck(
            agent=agent, method=method, detail=billing.DETAILS[method]
        )

    monkeypatch.setattr(billing, "check_auth", fake)
    workflow = load_workflow(flow)
    assert workflow.billing is BillingMode.SUBSCRIPTION
    with closing(EventStore(tmp_path / "db")) as store:
        if method != "unknown":
            with pytest.raises(BillingError, match="구독 모드"):
                WorkflowRun.start(store, workflow)
            assert not store.unfinished_runs()
            return
        job = WorkflowRun.start(store, workflow)
        assert job.execute().state is RunState.AWAITING_APPROVAL
        events = store.events(job.run_id)
        check = next(e["payload"] for e in events if e["type"] == "billing_check")
        assert check["level"] == "warning" and check["method"] == "unknown"
        step = next(e["payload"] for e in events if e["type"] == "step_finished")
        assert step["cost_kind"] == "estimated" and step["cost_usd"] == 0.12
        job.execute("reject", "종료")


def test_explicit_mode(flow, tmp_path, monkeypatch):
    original = flow.read_text()
    flow.write_text(original + "billing: invalid\n")
    with pytest.raises(ValueError, match="billing"):
        load_workflow(flow)
    flow.write_text(original + "billing: api_key\n")
    workflow = load_workflow(flow)
    assert workflow.billing is BillingMode.API_KEY
    monkeypatch.setattr(billing, "check_auth", lambda *args: pytest.fail("인증 조회"))
    with closing(EventStore(tmp_path / "db")) as store:
        job = WorkflowRun.start(store, workflow)
        assert job.execute().state is RunState.AWAITING_APPROVAL
        assert "cost_kind" not in str(store.events(job.run_id))
        job.execute("reject", "종료")


def test_agent_error_omits_credentials():
    for out in ("invalid", '{"is_error":true,"result":"private-marker"}'):
        result = parse_agent_output(CommandResult([], 1, out, "private-marker"))
        assert "private-marker" not in repr(result)


def test_server_refuses_key_before_registration(tmp_path, flow, monkeypatch):
    def key(agent, cwd):
        return billing.AuthCheck(agent=agent, method="api_key", detail="API 키")

    monkeypatch.setattr(billing, "check_auth", key)
    headers = {"Authorization": "Bearer test"}
    with TestClient(create_app(tmp_path / "db", "test"), headers=headers) as client:
        response = client.post("/api/runs", json={"workflow_path": str(flow)})
        assert response.status_code == 409
        assert "구독 모드" in response.json()["error"]["message"]
        assert client.get("/api/runs").json() == []


def test_subscription_from_fallback(tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr(tools, "FALLBACK_DIRS", [tmp_path])
    path = tmp_path / "claude"
    output = '{"loggedIn":true,"authMethod":"claude.ai"}'
    path.write_text(f"#!/bin/sh\necho '{output}'\n")
    path.chmod(0o755)
    check = billing.check_auth("claude")
    assert check.method == "subscription"
    assert check.path == str(path)


def test_no_executable(tmp_path, monkeypatch):
    monkeypatch.setenv("PATH", "")
    monkeypatch.setattr(tools, "FALLBACK_DIRS", [tmp_path])
    monkeypatch.setattr(billing, "run_status", lambda *a, **kw: pytest.fail("실행"))
    check = billing.check_auth("claude")
    assert check.method == "not_installed" and check.path is None
