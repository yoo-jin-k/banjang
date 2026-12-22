from pathlib import Path

from banjang.store import EventStore


def test_event_store_persists_in_order(tmp_path: Path) -> None:
    db = tmp_path / "events.db"
    store = EventStore(db)
    run_id = store.start_run("task", tmp_path)
    store.append(run_id, "step", {"n": 1})
    store.finish_run(run_id, "passed")
    store.close()

    reader = EventStore(db)
    events = reader.events(run_id)
    assert [e["seq"] for e in events] == [1, 2, 3]
    assert [e["type"] for e in events] == ["run_started", "step", "run_finished"]
    assert reader.run(run_id)["status"] == "passed"
    reader.close()
