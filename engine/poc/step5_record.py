"""PoC 5단계: 각 단계 결과를 SQLite에 기록하고 다시 조회하기

설계
- runs: 실행 한 번의 요약(작업, 대상 저장소, 최종 상태)
- events: 실행 중 일어난 일을 순서대로 쌓는 기록. 수정하거나 지우지 않고 추가만 합니다.
  나중에 "중단 후 이어서 실행"을 만들 때 마지막 이벤트를 읽어 어디까지 했는지 판단합니다.
- (run_id, seq)에 고유 제약을 걸어 같은 순번이 두 번 기록되지 않게 합니다.
- WAL 모드: 기록하는 동안에도 화면 같은 다른 프로세스가 읽을 수 있게 합니다.

정식 엔진에서는 SQLAlchemy와 Alembic으로 옮깁니다. PoC는 표준 라이브러리 sqlite3만 씁니다.

실행: (engine 폴더에서) uv run python poc/step5_record.py
주의: 4단계 흐름을 한 번 실행하므로 에이전트를 최대 3번 호출합니다.
"""

import json
import sqlite3
import uuid
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from step1_run import PLAYGROUND
from step2_worktree import create_worktree, remove_worktree, snapshot
from step3_agent import run_agent
from step4_retry import SPEC_TEST, TASK, pytest_runner, run_with_retries

DB_PATH = Path(__file__).resolve().parents[1] / ".banjang" / "poc.db"

SCHEMA = """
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


def now() -> str:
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

    def close(self) -> None:
        self.conn.close()

    def start_run(self, task: str, repo: Path) -> str:
        run_id = uuid.uuid4().hex[:12]
        with self.conn:
            self.conn.execute(
                "INSERT INTO runs (id, task, repo, status, created_at) VALUES (?, ?, ?, ?, ?)",
                (run_id, task, str(repo), "running", now()),
            )
        self.append(run_id, "run_started", {"task": task})
        return run_id

    def append(self, run_id: str, event_type: str, payload: dict[str, Any]) -> int:
        # 순번 계산과 추가를 한 트랜잭션에서 처리합니다. 동시에 두 곳에서 써도
        # UNIQUE 제약이 중복 순번을 막아 기록 순서가 섞이지 않습니다.
        with self.conn:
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
                    now(),
                ),
            )
        return seq

    def finish_run(self, run_id: str, status: str) -> None:
        self.append(run_id, "run_finished", {"status": status})
        with self.conn:
            self.conn.execute(
                "UPDATE runs SET status = ?, finished_at = ? WHERE id = ?",
                (status, now(), run_id),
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


def main() -> None:
    before = snapshot(PLAYGROUND)
    with closing(EventStore(DB_PATH)) as store:
        run_id = store.start_run(TASK, PLAYGROUND)
        wt = create_worktree(PLAYGROUND)
        store.append(run_id, "worktree_created", {"branch": wt.branch})
        status = "error"
        try:
            (wt.path / "test_spec.py").write_text(SPEC_TEST, encoding="utf-8")
            report = run_with_retries(
                TASK,
                agent=lambda prompt: run_agent(prompt, wt.path),
                run_tests=pytest_runner(wt.path),
                emit=lambda t, p: store.append(run_id, t, p) and None,
            )
            status = report.outcome.value
        finally:
            # 예외로 끝나도 실행 상태가 running으로 남지 않게 마무리 기록을 남깁니다.
            remove_worktree(wt)
            store.append(run_id, "worktree_removed", {"branch": wt.branch})
            store.finish_run(run_id, status)

    # 기록이 실제로 남았는지 새 연결로 다시 열어 조회합니다.
    with closing(EventStore(DB_PATH)) as reader:
        print(f"DB: {DB_PATH}")
        print(f"실행: {reader.run(run_id)}")
        print("\n타임라인:")
        for e in reader.events(run_id):
            p = {k: v for k, v in e["payload"].items() if k != "summary"}
            print(f"  {e['seq']:>2}. {e['created_at']} {e['type']:<17} {p}")
    print(f"\n원본 HEAD와 변경 목록 동일: {before == snapshot(PLAYGROUND)}")


if __name__ == "__main__":
    main()
