import os
import shutil
from collections.abc import Mapping, Sequence
from pathlib import Path

FALLBACK_DIRS = (
    Path.home() / ".local/bin",
    Path("/opt/homebrew/bin"),
    Path("/usr/local/bin"),
)


def search_path(base: str | None, extra: Sequence[Path] | None = None) -> str:
    dirs = FALLBACK_DIRS if extra is None else extra
    entries = [*(base or "").split(os.pathsep), *map(str, dirs)]
    return os.pathsep.join(dict.fromkeys(entry for entry in entries if entry))


def find_tool(
    name: str,
    env: Mapping[str, str] | None = None,
    extra: Sequence[Path] | None = None,
) -> str | None:
    base = os.environ if env is None else env
    found = shutil.which(name, path=search_path(base.get("PATH"), extra))
    return os.path.abspath(found) if found else None


def with_search_path(env: Mapping[str, str]) -> dict[str, str]:
    return {**env, "PATH": search_path(env.get("PATH"))}
