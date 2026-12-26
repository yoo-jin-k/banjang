import json
import re
import shlex
import tomllib
from pathlib import Path

from fastapi import HTTPException

from .models import ProjectTests, Suggestion


def parse_command(value: str | None) -> list[str] | None:
    if value is None:
        return None
    if len(value) > 4096:
        raise HTTPException(422, "명령은 4096자까지 입력해 주세요.")
    if not value.isprintable():
        raise HTTPException(422, "줄바꿈과 제어 문자는 사용할 수 없습니다.")
    try:
        args = shlex.split(value)
    except ValueError as exc:
        raise HTTPException(422, "따옴표와 이스케이프 문자를 확인해 주세요.") from exc
    if not args or any(not arg.strip() for arg in args):
        raise HTTPException(422, "명령과 인자는 비워 둘 수 없습니다.")
    if set(args) & {"&&", "||", "|", ";", "&", ">", "<"}:
        raise HTTPException(422, "셸 연산자는 사용할 수 없습니다.")
    return args


def read_config(path: Path) -> str:
    with path.open("rb") as stream:
        data = stream.read(262145)
    if len(data) > 262144:
        raise ValueError
    return data.decode("utf-8")


def pytest_dependency(data: object) -> bool:
    if isinstance(data, dict):
        return "pytest" in data or any(pytest_dependency(v) for v in data.values())
    if isinstance(data, list):
        return any(pytest_dependency(v) for v in data)
    return isinstance(data, str) and bool(
        re.match(r"(?i)^pytest(?:$|[\s\[<>=!~;@])", data)
    )


def has_pytest(data: dict) -> bool:
    project = data.get("project", {})
    tool = data.get("tool", {})
    poetry = tool.get("poetry", {})
    return "pytest" in tool or any(
        pytest_dependency(group)
        for group in (
            project.get("dependencies"),
            project.get("optional-dependencies"),
            data.get("dependency-groups"),
            tool.get("uv", {}).get("dev-dependencies"),
            poetry.get("dependencies"),
            poetry.get("dev-dependencies"),
            poetry.get("group"),
        )
    )


def suggest(repo: Path) -> Suggestion | None:
    def file(name: str) -> bool:
        path = repo / name
        return not path.is_symlink() and path.is_file()

    def test_files(folder: Path) -> bool:
        return not folder.is_symlink() and any(
            p.is_file() and not p.is_symlink() for p in folder.glob("test_*.py")
        )

    choices = []
    try:
        for wrapper in ("gradlew", "mvnw"):
            if file(wrapper):
                choices.append(Suggestion(command=f"./{wrapper} test"))
        if file("package.json"):
            package = json.loads(read_config(repo / "package.json"))
            script = package.get("scripts", {}).get("test", "")
            if script.strip() and "no test specified" not in script.lower():
                locks = {
                    "package-lock.json": ("npm test", "npm ci"),
                    "pnpm-lock.yaml": ("pnpm test", "pnpm install --frozen-lockfile"),
                    "yarn.lock": ("yarn test", "yarn install"),
                }
                matches = [pair for name, pair in locks.items() if file(name)]
                for command, setup in matches or [
                    ("npm test", "npm install --no-package-lock")
                ]:
                    choices.append(Suggestion(command=command, setup=setup))
        if file("uv.lock"):
            if file("pyproject.toml") and has_pytest(
                tomllib.loads(read_config(repo / "pyproject.toml"))
            ):
                choices.append(Suggestion(command="uv run pytest -q"))
        elif (
            file("pytest.ini")
            or file("conftest.py")
            or test_files(repo)
            or test_files(repo / "tests")
        ):
            choices.append(Suggestion(command="uvx pytest -q"))
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        return None
    return choices[0] if len(choices) == 1 else None


def project_settings(
    repo: Path, saved: tuple[list[str] | None, list[str] | None] | None
) -> ProjectTests:
    command, setup = saved or (None, None)
    return ProjectTests(
        repo=str(repo),
        configured=saved is not None,
        command=shlex.join(command) if command else None,
        setup=shlex.join(setup) if setup else None,
        suggestion=suggest(repo),
    )
