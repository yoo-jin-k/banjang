import errno
import json
import os
import stat
import subprocess
from contextlib import closing, contextmanager
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import FastAPI, HTTPException

from ..git import GitError, matches_worktree
from ..store import EventStore
from ..wiring import WorkflowRun
from .models import FileChange, WorkspaceChanges, WorkspaceFiles, WorkspaceText

LIMIT = 1024 * 1024
CHANGE_LIMIT = 1000
GONE = "작업 폴더가 없거나 정리되었습니다. 프로젝트 원본을 선택해 주세요."
DENIED = "목록에서 읽을 수 있는 파일을 선택해 주세요."
DIFF = ("diff", "--cached", "--no-ext-diff", "--no-textconv", "-M")


def command(root, *args, optional=False, data=None, extra=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        GIT_NO_LAZY_FETCH="1",
        GIT_TERMINAL_PROMPT="0",
    )
    if extra:
        env.update(extra)
    result = subprocess.run(
        [
            "git",
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.splitIndex=false",
            *args,
        ],
        cwd=root,
        check=False,
        input=data,
        capture_output=True,
        timeout=10,
        env=env,
    )
    if result.returncode and not (optional and result.returncode == 1):
        raise OSError
    return result.stdout


def valid(name):
    forbidden = {"", ".", "..", ".git"}
    if any(part.casefold() in forbidden for part in name.split("/")):
        return False
    return not any(0xDC80 <= ord(c) <= 0xDCFF for c in name)


@contextmanager
def parent_fd(root, name):
    # 각 폴더를 열린 디스크립터에 고정해 경로 교체와 링크 추적을 막습니다.
    parts = name.split("/")
    parent = os.dup(root)
    try:
        for part in parts[:-1]:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            child = os.open(part, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        yield parent, parts[-1]
    finally:
        os.close(parent)


def open_file(root, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        with parent_fd(root, name) as (parent, leaf):
            fd = os.open(leaf, flags, dir_fd=parent)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            return None
        return os.fdopen(fd, "rb")
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENXIO, errno.ENOTDIR, errno.EISDIR):
            return None
        raise


def text(branch, data, binary=False):
    reason = None
    content = None
    if len(data) > LIMIT:
        reason = "too_large"
    elif binary or b"\0" in data:
        reason = "binary"
    else:
        try:
            content = data.decode()
        except UnicodeError:
            reason = "invalid_utf8"
    return WorkspaceText(branch=branch, content=content, reason=reason)


def inventory(repo):
    staged = command(repo, "ls-files", "--stage", "-z")
    names = set()
    blocked = set()
    for record in os.fsdecode(staged).split("\0")[:-1]:
        meta, name = record.split("\t", 1)
        if not meta.startswith("100"):
            blocked.add(name)
        names.add(name)
    others = command(repo, "ls-files", "--others", "--exclude-standard", "-z")
    names.update(os.fsdecode(others).split("\0")[:-1])
    return sorted(filter(valid, names - blocked))


def metadata(repo, name, directories):
    parent = repo
    for part in name.split("/")[:-1]:
        parent /= part
        if parent not in directories:
            if not stat.S_ISDIR(parent.lstat().st_mode):
                return None
            directories.add(parent)
    return (repo / name).lstat()


def candidates(run, original, base):
    raw = run(
        "status",
        "--porcelain",
        "-z",
        "--untracked-files=all",
        "--no-renames",
        "--ignore-submodules=all",
    )
    names = set()
    untracked = set()
    conflicts = set()
    for record in os.fsdecode(raw).split("\0")[:-1]:
        name = record[3:]
        if record[:2] == "??":
            untracked.add(name)
            continue
        names.add(name)
        if record[:2] in {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}:
            conflicts.add(name)
    if original:
        committed = run(
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--ignore-submodules=all",
            "--name-only",
            "-z",
            *base,
            "HEAD",
            "--",
        )
        names.update(os.fsdecode(committed).split("\0")[:-1])
    tracked = sorted(filter(valid, names))
    new = sorted(filter(valid, untracked - names))
    selected = tracked[:CHANGE_LIMIT]
    selected.extend(new[: CHANGE_LIMIT - len(selected)])
    truncated = len(tracked) + len(new) > CHANGE_LIMIT
    return selected, conflicts.intersection(selected), truncated


def changes(run, base, conflicts):
    raw = run(*DIFF, "--name-status", "-z", *base, "--")
    stats = run(*DIFF, "--numstat", "-z", *base, "--")
    paths = iter(raw.decode(errors="surrogateescape").split("\0")[:-1])
    counts = iter(stats.split(b"\0")[:-1])
    labels = {"A": "added", "D": "deleted", "R": "renamed", "M": "modified"}
    for code in paths:
        old = next(paths) if code.startswith("R") else None
        name = next(paths)
        plus, minus, tail = next(counts).split(b"\t", 2)
        if not tail:
            next(counts)
            next(counts)
        if not valid(name) or (old and not valid(old)):
            continue
        status = "conflicted" if name in conflicts else labels.get(code[0], "modified")
        conflicts.discard(name)
        yield FileChange(
            path=name,
            old_path=old,
            status=status,
            additions=None if plus == b"-" else int(plus),
            deletions=None if minus == b"-" else int(minus),
        )

    # 충돌 표시를 지워 HEAD와 같아져도 인덱스의 충돌은 남을 수 있습니다.
    for name in sorted(filter(valid, conflicts)):
        yield FileChange(
            path=name, old_path=None, status="conflicted", additions=0, deletions=0
        )


def filter_settings(repo):
    # 줄바꿈 설정은 유지하되 저장소가 지정한 외부 변환 명령은 실행하지 않습니다.
    keys = command(
        repo,
        "config",
        "--null",
        "--name-only",
        "--get-regexp",
        r"^filter\..*\.(clean|process|required)$",
        optional=True,
    )
    extra = {}
    names = os.fsdecode(keys).split("\0")[:-1]
    for index, key in enumerate(names):
        extra[f"GIT_CONFIG_KEY_{index}"] = key
        value = "false" if key.endswith(".required") else ""
        extra[f"GIT_CONFIG_VALUE_{index}"] = value
    extra["GIT_CONFIG_COUNT"] = str(len(names))
    return extra


def snapshot(run, repo, root, names, base, conflicts):
    run("read-tree", *(base or ["--empty"]))
    entries = {}
    if base:
        for start in range(0, len(names), 32):
            batch = names[start : start + 32]
            raw = run("ls-files", "--stage", "-z", "--", *batch)
            for entry in raw.split(b"\0")[:-1]:
                meta, path = entry.split(b"\t", 1)
                entries[os.fsdecode(path)] = meta.split()[:2]

    updates = bytearray()
    blocked = set()
    large = {}
    for name in names:
        previous = entries.get(name)
        if previous and previous[0] == b"160000":
            blocked.add(name)
            continue
        try:
            info = metadata(repo, name, set())
        except FileNotFoundError:
            if previous:
                zero = b"0" * len(previous[1])
                updates.extend(b"0 " + zero + b"\t" + name.encode() + b"\0")
            continue
        if info is None:
            blocked.add(name)
            continue
        if stat.S_ISLNK(info.st_mode):
            mode = b"120000"
            with parent_fd(root, name) as (parent, leaf):
                data = os.fsencode(os.readlink(leaf, dir_fd=parent))
            options = ["--no-filters"]
        elif stat.S_ISREG(info.st_mode):
            mode = b"100755" if info.st_mode & stat.S_IXUSR else b"100644"
            data = None
            if info.st_size <= LIMIT:
                stream = open_file(root, name)
                if not stream:
                    raise OSError
                with stream:
                    data = stream.read(LIMIT + 1)
            if data is None or len(data) > LIMIT:
                status = "modified" if previous else "added"
                large[name] = "conflicted" if name in conflicts else status
                conflicts.discard(name)
                continue
            options = [f"--path={name}"]
        else:
            blocked.add(name)
            continue
        # 경로가 링크로 교체돼도 Git이 다시 열지 않도록 본문만 전달합니다.
        oid = run("hash-object", "-w", "--stdin", *options, data=data).strip()
        updates.extend(mode + b" " + oid + b"\t" + name.encode() + b"\0")
    if updates:
        run("update-index", "-z", "--index-info", data=updates)
    return blocked, large


def change_rows(run, base, conflicts, blocked, large):
    for row in changes(run, base, conflicts):
        if row.path not in blocked and row.old_path not in blocked:
            yield row
    for name, status in large.items():
        yield FileChange(
            path=name, old_path=None, status=status, additions=None, deletions=None
        )


def inspect_files(repo, original, root, kind, path):
    branch = command(repo, "branch", "--show-current").decode(errors="replace").strip()
    branch = branch or "분리된 HEAD"
    if kind in ("files", "file"):
        files = []
        directories = set()
        for name in inventory(repo):
            try:
                info = metadata(repo, name, directories)
            except (FileNotFoundError, NotADirectoryError):
                continue
            if info is None or not stat.S_ISREG(info.st_mode):
                continue
            if name == path:
                if stream := open_file(root, name):
                    with stream:
                        return text(branch, stream.read(LIMIT + 1))
                raise HTTPException(422, DENIED)
            files.append(name)
            if len(files) >= (5000 if path else 5001):
                break
        if path is not None:
            raise HTTPException(422, DENIED)
        return WorkspaceFiles(
            branch=branch, files=files[:5000], truncated=len(files) > 5000
        )

    head = command(repo, "rev-parse", "--verify", "--quiet", "HEAD", optional=True)
    if original:
        tip = command(original, "rev-parse", "HEAD").strip()
        head = command(repo, "merge-base", tip, "HEAD")
    base = head.decode().split()
    objects = command(repo, "rev-parse", "--git-path", "objects").rstrip(b"\n")
    store = (repo / os.fsdecode(objects)).resolve()
    settings = filter_settings(repo)
    current = partial(command, repo, extra=settings)
    names, conflicts, truncated = candidates(current, original, base)
    if not names:
        if kind == "changes":
            return WorkspaceChanges(branch=branch, changes=[], truncated=truncated)
        raise HTTPException(422, DENIED)
    # 객체 검색 경로에 구분자가 포함되어도 원본 저장소 하나로 해석해야 합니다.
    alternate = json.dumps(str(store), ensure_ascii=False)
    with TemporaryDirectory() as directory:
        folder = Path(directory)
        (folder / "objects").mkdir()
        extra = {
            **settings,
            "GIT_INDEX_FILE": str(folder / "index"),
            "GIT_OBJECT_DIRECTORY": str(folder / "objects"),
            "GIT_ALTERNATE_OBJECT_DIRECTORIES": alternate,
        }
        run = partial(command, repo, extra=extra)
        blocked, large = snapshot(run, repo, root, names, base, conflicts)
        rows = list(change_rows(run, base, conflicts, blocked, large))
        if kind == "changes":
            return WorkspaceChanges(branch=branch, changes=rows, truncated=truncated)
        for row in rows:
            if row.path == path:
                if path in large:
                    return WorkspaceText(
                        branch=branch, content=None, reason="too_large"
                    )
                paths = [row.old_path, path] if row.old_path else [path]
                patch = run(*DIFF, *base, "--", *paths)
                return text(branch, patch, row.additions is None)
        raise HTTPException(422, DENIED)


def register(app: FastAPI, database: Path, project_repo):
    @contextmanager
    def target(repo, run_id):
        if (repo is None) == (run_id is None):
            raise HTTPException(422, "프로젝트 또는 실행 하나를 선택해 주세요.")
        original = None
        try:
            if repo is not None:
                folder = project_repo(repo)
            else:
                with closing(EventStore(database)) as store:
                    wt = WorkflowRun.open(store, run_id).worktree
                if not matches_worktree(wt):
                    raise HTTPException(409, GONE)
                folder, original = wt.path, wt.repo
            root = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except (ValueError, KeyError, OSError, GitError) as exc:
            if repo is not None:
                raise HTTPException(422, "저장소를 열 수 없습니다.") from exc
            raise HTTPException(409, GONE) from exc
        try:
            yield folder, original, root
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            if original and not folder.exists():
                raise HTTPException(409, GONE) from exc
            raise HTTPException(422, "파일 조회에 실패했습니다.") from exc
        finally:
            os.close(root)

    @app.get("/api/workspace/files")
    def files(repo: str | None = None, run_id: str | None = None) -> WorkspaceFiles:
        with target(repo, run_id) as args:
            return inspect_files(*args, "files", None)

    @app.get("/api/workspace/changes")
    def listing(repo: str | None = None, run_id: str | None = None) -> WorkspaceChanges:
        with target(repo, run_id) as args:
            return inspect_files(*args, "changes", None)

    @app.get("/api/workspace/file")
    def file(
        path: str, repo: str | None = None, run_id: str | None = None
    ) -> WorkspaceText:
        with target(repo, run_id) as args:
            return inspect_files(*args, "file", path)

    @app.get("/api/workspace/diff")
    def diff(
        path: str, repo: str | None = None, run_id: str | None = None
    ) -> WorkspaceText:
        with target(repo, run_id) as args:
            return inspect_files(*args, "diff", path)
