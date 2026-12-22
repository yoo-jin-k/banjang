import pytest

from banjang.replay import RunSnapshot, replay
from banjang.state import InvalidTransition, RunState


def change(before, after, reason=""):
    return {
        "type": "state_changed",
        "payload": {"from": before, "to": after, "reason": reason},
    }


def test_empty_history():
    assert replay([]) == RunSnapshot(RunState.CREATED, 0)


def test_replay_counts_only_transitions():
    events = [
        change("created", "implementing"),
        {"type": "step_started"},
        change("implementing", "testing"),
        change("testing", "implementing", "실패 로그"),
        {"type": "step_started"},
    ]
    assert replay(events) == RunSnapshot(
        RunState.IMPLEMENTING, 2, "실패 로그", RunState.TESTING
    )


@pytest.mark.parametrize(
    "event",
    [
        change("created", "testing"),
        change("testing", "reviewing"),
        change("created", "unknown"),
    ],
)
def test_invalid_history(event):
    with pytest.raises(InvalidTransition):
        replay([event])
