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
