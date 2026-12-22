import pytest

from banjang.workflow import load_workflow


def test_load(tmp_path):
    file = tmp_path / "flow.yaml"
    file.write_text("name: fix\nrepo: ../repo\ntask: |\n  수정\n")
    workflow = load_workflow(file)
    assert workflow.repo == tmp_path.parent / "repo"
    assert workflow.task == "수정\n"
    assert workflow.tests.command == ["uvx", "pytest", "-q"]


@pytest.mark.parametrize(
    ("line", "field"),
    [
        ("agent: {kind: invalid}", "agent.kind"),
        ("tests: {command: []}", "tests.command"),
        ("limits: {max_retries: -1}", "limits.max_retries"),
        ("review: {unknown: 1}", "review.unknown"),
        ("unknown: 1", "unknown"),
        ("agent: {timeout_seconds: true}", "agent.timeout_seconds"),
        ("review: [", "YAML"),
    ],
)
def test_invalid(tmp_path, line, field):
    file = tmp_path / "bad.yaml"
    file.write_text(f"name: fix\nrepo: .\ntask: task\n{line}")
    with pytest.raises(ValueError, match=field):
        load_workflow(file)
