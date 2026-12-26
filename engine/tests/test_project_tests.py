import sqlite3
from contextlib import closing

import pytest
from fastapi.testclient import TestClient

from banjang import billing
from banjang.git import git
from banjang.server.app import create_app
from banjang.server.project_tests import suggest
from banjang.store import EventStore
from banjang.workflow import load_workflow

ROUTE = "/api/project-tests"
HEADERS = {"Authorization": "Bearer test"}


@pytest.fixture
def client(tmp_path):
    app = create_app(tmp_path / "db", "test", runner=lambda *_: None)
    with TestClient(app) as session:
        yield session


def test_project_storage(tmp_path, flow, client):
    repo = load_workflow(flow).repo
    other = tmp_path / "other"
    other.mkdir()
    git(other, "init")
    (repo / "gradlew").touch()
    query = {"repo": str(repo)}
    body = {**query, "command": "run 'two words'", "setup": "npm ci"}
    for method, options in [
        (client.get, {"params": query}),
        (client.post, {"json": body}),
    ]:
        assert method(ROUTE, **options).status_code == 401
        denied = {**HEADERS, "Origin": "https://example.org"}
        assert method(ROUTE, headers=denied, **options).status_code == 403
    client.headers.update(HEADERS)
    initial = client.get(ROUTE, params=query).json()
    assert initial == {
        **query,
        "configured": False,
        "command": None,
        "setup": None,
        "suggestion": {"command": "./gradlew test", "setup": None},
    }
    assert client.post(ROUTE, json=body).json() == {
        **initial,
        **body,
        "configured": True,
    }
    assert client.get(ROUTE, params=query).json()["command"] == body["command"]
    with closing(EventStore(tmp_path / "db")) as store:
        assert store.project_tests(repo) == (["run", "two words"], ["npm", "ci"])
    assert not client.get(ROUTE, params={"repo": str(other)}).json()["configured"]
    body.update(command=None, setup=None)
    assert client.post(ROUTE, json=body).json() == {**initial, "configured": True}
    assert client.get(ROUTE, params=query).json() == {**initial, "configured": True}


def test_existing_database(tmp_path):
    db = tmp_path / "old"
    with closing(sqlite3.connect(db)) as conn:
        conn.executescript(
            "CREATE TABLE runs (id TEXT PRIMARY KEY, task TEXT);"
            "INSERT INTO runs VALUES ('old', '작업');"
        )
    with closing(EventStore(db)) as store:
        assert store.run("old")["task"] == "작업"
        assert store.project_tests(tmp_path) is None


def test_unconfigured(flow, client, monkeypatch):
    monkeypatch.setattr(billing, "check_auth", lambda *_: pytest.fail("로그인 확인"))
    repo = load_workflow(flow).repo
    (repo / "mvnw").touch()
    client.headers.update(HEADERS)
    task = {"id": "a", "agent": {"kind": "claude"}, "task": "수정"}
    for route, body in [("runs", {"task": "수정"}), ("plans", {"tasks": [task]})]:
        response = client.post("/api/" + route, json={"repo": str(repo), **body})
        assert response.status_code == 409
        assert response.json()["error"]["message"] == "테스트 명령을 먼저 정해 주세요."
    assert client.get("/api/runs").json() == []


@pytest.mark.parametrize(
    "value",
    [" ", "''", "a\nb", "a\tb", "a\0", "'x", "a" * 4097]
    + [f"a {op} b" for op in ("&&", "||", "|", ";", "&", ">", "<")],
)
def test_invalid_command(client, flow, value):
    repo = str(load_workflow(flow).repo)
    for command, setup in [(value, None), ("test", value), (None, "prepare")]:
        body = {"repo": repo, "command": command, "setup": setup}
        response = client.post(ROUTE, headers=HEADERS, json=body)
        assert response.status_code == 422
        assert response.json()["error"]["message"] != "요청 필드를 확인해 주세요."


@pytest.mark.parametrize(
    ("lock", "command", "setup"),
    [
        ("package-lock.json", "npm test", "npm ci"),
        ("pnpm-lock.yaml", "pnpm test", "pnpm install --frozen-lockfile"),
        ("yarn.lock", "yarn test", "yarn install"),
        (None, "npm test", "npm install --no-package-lock"),
    ],
)
def test_node(tmp_path, lock, command, setup):
    package = tmp_path / "package.json"
    if lock:
        (tmp_path / lock).touch()
    for invalid in [
        "{",
        "[]",
        " " * 300000 + "{}",
        '{"scripts":{"test":"no test specified"}}',
    ]:
        package.write_text(invalid)
        assert suggest(tmp_path) is None
    package.write_text('{"scripts":{"test":"vitest"}}')
    assert suggest(tmp_path).model_dump() == {"command": command, "setup": setup}
    (tmp_path / "gradlew").touch()
    assert suggest(tmp_path) is None


@pytest.mark.parametrize(
    "marker", ["pytest.ini", "conftest.py", "test_x.py", "tests/test_x.py"]
)
def test_python(tmp_path, marker):
    (tmp_path / "tests").mkdir()
    assert suggest(tmp_path) is None
    (tmp_path / marker).touch()
    assert suggest(tmp_path).command == "uvx pytest -q"
    (tmp_path / "uv.lock").touch()
    assert suggest(tmp_path) is None
    project = tmp_path / "pyproject.toml"
    project.write_text("[")
    assert suggest(tmp_path) is None
    project.write_text('[dependency-groups]\ndev=["pytest>=8"]')
    assert suggest(tmp_path).command == "uv run pytest -q"


def test_wrappers(tmp_path):
    (tmp_path / "mvnw").touch()
    assert suggest(tmp_path).command == "./mvnw test"
    (tmp_path / "gradlew").touch()
    assert suggest(tmp_path) is None
