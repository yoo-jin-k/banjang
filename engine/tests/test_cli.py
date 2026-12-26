from typer.testing import CliRunner

from banjang.cli import app


def test_cli(tmp_path, flow):
    runner = CliRunner()

    def invoke(*args, code=0):
        result = runner.invoke(app, [*args, "--db", str(tmp_path / "db")])
        assert result.exit_code == code, (result.output, result.exception)
        return result.output

    key, state = invoke("run", str(flow)).split()
    assert state == "awaiting_approval"
    assert key in invoke("status")
    assert "step_finished" in invoke("status", key)
    assert "+added" in invoke("diff", key)
    assert "awaiting_approval" in invoke("resume", key)
    original = tmp_path / "repo" / "a"
    original.write_text("변경")
    for action in ("approve", "resume"):
        output = invoke(action, key, code=1)
        assert "awaiting_approval" in output
        assert "병합 실패: 원본 작업 트리에 변경이 있습니다." in output
    original.write_text("old\n")
    assert "succeeded" in invoke("approve", key)
    assert key not in invoke("status")
    invoke("approve", key, code=2)
    key = invoke("run", str(flow)).split()[0]
    assert "rejected" in invoke("reject", key, "--reason", "보류", code=1)


def test_invalid_flow(tmp_path):
    path = tmp_path / "bad.yaml"
    path.write_text("unknown: 1")
    result = CliRunner().invoke(app, ["run", str(path), "--db", str(tmp_path / "db")])
    assert result.exit_code == 2
    assert "unknown" in result.output


def test_run_options(tmp_path, flow, monkeypatch):
    from banjang.wiring import WorkflowRun

    plans = []

    def capture(store, workflow):
        plans.append(workflow)
        raise ValueError("실행 생략")

    monkeypatch.setattr(WorkflowRun, "start", capture)
    args = ["run", str(flow), "--db", str(tmp_path / "db")]
    runner = CliRunner()
    runner.invoke(app, [*args, "--agent", "codex"])
    runner.invoke(app, [*args, "--model", "opus"])
    assert [(p.agent.kind, p.agent.model) for p in plans] == [
        ("codex", None),
        ("claude", "opus"),
    ]
