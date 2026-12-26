import os

import pytest

from banjang import tools


def executable(folder):
    folder.mkdir()
    path = folder / "uvx"
    path.touch(mode=0o755)
    return path


@pytest.mark.parametrize("base", ["", "unrelated"])
def test_fallback(tmp_path, base):
    path = executable(tmp_path / "extra")
    env = {"PATH": str(tmp_path / base) if base else ""}
    assert tools.find_tool("uvx", env, [path.parent]) == str(path)


def test_existing_path_first(tmp_path):
    first = executable(tmp_path / "first")
    other = executable(tmp_path / "other")
    env = {"PATH": str(first.parent)}
    assert tools.find_tool("uvx", env, [other.parent]) == str(first)


def test_unique_path_copy(tmp_path, monkeypatch):
    first, second = tmp_path / "first", tmp_path / "second"
    monkeypatch.setattr(tools, "FALLBACK_DIRS", [first, second, second])
    base = os.pathsep.join([str(first), "", str(first)])
    env = {"PATH": base}
    updated = tools.with_search_path(env)
    assert updated["PATH"].split(os.pathsep) == [str(first), str(second)]
    assert env == {"PATH": base}


def test_missing(tmp_path):
    assert tools.find_tool("uvx", {}, [tmp_path]) is None
