import json
import sqlite3
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

DEFAULT_DB_PATH = Path(".banjang") / "events.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS project_tests (
    repo TEXT PRIMARY KEY,
    command TEXT,
    setup TEXT
);
CREATE TABLE IF NOT EXISTS runs (
    id          TEXT PRIMARY KEY,
    task        TEXT NOT NULL,
    repo        TEXT NOT NULL,
    status      TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    finished_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id     TEXT NOT NULL REFERENCES runs(id),
    seq        INTEGER NOT NULL,
    type       TEXT NOT NULL,
    payload    TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (run_id, seq)
);
"""


def _now() -> str:
    # 시간대 혼동을 막으려고 UTC ISO 형식으로 저장하고, 보여 줄 때만 변환합니다.
    return datetime.now(UTC).isoformat(timespec="milliseconds")


class EventStore:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(path)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.executescript(SCHEMA)

    def project_tests(
        self, repo: Path
    ) -> tuple[list[str] | None, list[str] | None] | None:
        row = self.conn.execute(
            "SELECT command, setup FROM project_tests WHERE repo=?", (str(repo),)
        ).fetchone()
        if row is None:
            return None
        return json.loads(row["command"]), json.loads(row["setup"])

    def save_project_tests(
        self, repo: Path, command: list[str] | None, setup: list[str] | None
    ) -> None:
        with self.conn:
            self.conn.execute(
                "INSERT INTO project_tests VALUES (?, ?, ?) "
                "ON CONFLICT(repo) DO UPDATE SET "
                "command=excluded.command, setup=excluded.setup",
                (str(repo), json.dumps(command), json.dumps(setup)),
            )

    def close(self) -> None:
        self.conn.close()

    def start_run(
        self,
        task: str,
        repo: Path,
        *,
        worktree: dict[str, Any] | None = None,
        workflow: dict[str, Any] | None = None,
    ) -> str:
        run_id = uuid.uuid4().hex[:12]
        with self.conn:
            self._insert_run(run_id, task, repo, workflow)
            if worktree is not None:
                self._append(run_id, "worktree_created", worktree)
        return run_id

    def start_plan(
        self, workflows: dict[str, dict[str, Any]], parents: dict[str, list[str]]
    ) -> dict[str, str]:
        keys = {name: uuid.uuid4().hex[:12] for name in workflows}
        plan_id = next(iter(keys.values()))
        with self.conn:
            for name, workflow in workflows.items():
                key = keys[name]
                self._insert_run(
                    key, workflow["task"], workflow["repo"], workflow, plan_id
                )
                if parents[name]:
                    dependencies = [
                        {"id": parent, "run_id": keys[parent]}
                        for parent in parents[name]
                    ]
                    self._append(key, "dependencies_set", {"depends_on": dependencies})
        return keys

    def _insert_run(self, run_id, task, repo, workflow, plan_id=None):
        self.conn.execute(
            "INSERT INTO runs (id, task, repo, status, created_at) VALUES (?, ?, ?, ?, ?)",
            (run_id, task, str(repo), "running", _now()),
        )
        payload = {"task": task}
        if plan_id:
            payload["plan_id"] = plan_id
        self._append(run_id, "run_started", payload)
        if workflow is not None:
            self._append(run_id, "workflow_loaded", {"workflow": workflow})

    def append(self, run_id: str, event_type: str, payload: dict[str, Any]) -> int:
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            return self._append(run_id, event_type, payload)

    def append_events(
        self, run_id: str, events: list[tuple[str, dict[str, Any]]], expected_seq: int
    ) -> None:
        # 단계 완료와 전이를 함께 저장해야 복원 시 완료된 단계를 건너뛸 수 있습니다.
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            for offset, (kind, data) in enumerate(events, start=1):
                if self._append(run_id, kind, data) != expected_seq + offset:
                    raise RuntimeError("다른 실행자가 기록을 변경했습니다.")

    def _append(self, run_id: str, event_type: str, payload: dict[str, Any]) -> int:
        row = self.conn.execute(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?",
            (run_id,),
        ).fetchone()
        seq = int(row[0])
        self.conn.execute(
            "INSERT INTO events (run_id, seq, type, payload, created_at)"
            " VALUES (?, ?, ?, ?, ?)",
            (
                run_id,
                seq,
                event_type,
                json.dumps(payload, ensure_ascii=False),
                _now(),
            ),
        )
        return seq

    def fail_waiting(self, run_id: str, reason: str, expected_seq: int) -> None:
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            change = {"from": "created", "to": "failed", "reason": reason}
            if self._append(run_id, "state_changed", change) != expected_seq + 1:
                raise RuntimeError("다른 실행자가 기록을 변경했습니다.")
            self._finish(run_id, "failed")

    def finish_run(self, run_id: str, status: str) -> None:
        with self.conn:
            self.conn.execute("BEGIN IMMEDIATE")
            if self.conn.execute(
                "SELECT 1 FROM runs WHERE id = ? AND finished_at IS NOT NULL", (run_id,)
            ).fetchone():
                return
            self._finish(run_id, status)

    def _finish(self, run_id: str, status: str) -> None:
        self._append(run_id, "run_finished", {"status": status})
        self.conn.execute(
            "UPDATE runs SET status = ?, finished_at = ? WHERE id = ?",
            (status, _now(), run_id),
        )

    def events(self, run_id: str) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT seq, type, payload, created_at FROM events WHERE run_id = ? ORDER BY seq",
            (run_id,),
        ).fetchall()
        return [{**dict(r), "payload": json.loads(r["payload"])} for r in rows]

    def run(self, run_id: str) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return dict(row) if row else None

    def unfinished_runs(self) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM runs WHERE finished_at IS NULL ORDER BY created_at, id"
        )
        return [dict(row) for row in rows]
