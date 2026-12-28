import pytest

from banjang.state import (
    TRANSITIONS,
    InvalidTransition,
    RunState,
    is_terminal,
    transition,
)


def test_transition_matrix():
    expected = {
        "created": {"implementing", "failed", "rejected"},
        "implementing": {
            "testing",
            "failed",
            "usage_limited",
            "awaiting_approval",
            "rejected",
        },
        "testing": {
            "reviewing",
            "implementing",
            "failed",
            "awaiting_approval",
            "rejected",
        },
        "reviewing": {"awaiting_approval", "implementing", "failed", "rejected"},
        "awaiting_approval": {"implementing", "merging", "rejected", "failed"},
        "merging": {"succeeded", "failed", "awaiting_approval"},
    }
    for state in RunState:
        allowed = expected.get(state.value, set())
        assert isinstance(TRANSITIONS[state], frozenset)
        assert is_terminal(state) == (not allowed)
        for target in RunState:
            if target.value in allowed:
                assert transition(state, target) is target
            else:
                with pytest.raises(InvalidTransition):
                    transition(state, target)
