import json

import pytest

from banjang.adapters import claude, codex
from banjang.runner import CommandResult


def output(data):
    return CommandResult([], 0, json.dumps(data), "")


def test_claude_usage():
    data = {
        "usage": {
            "input_tokens": 2,
            "cache_creation_input_tokens": 3,
            "cache_read_input_tokens": 5,
        },
        "modelUsage": {"model": {"contextWindow": 100}},
    }
    result = claude.parse_agent_output(output(data))
    assert (result.context_tokens, result.context_window) == (10, 100)


@pytest.mark.parametrize("value", [None, True, "123", [], -1])
def test_invalid_usage(value):
    data = {
        "usage": {
            "input_tokens": value,
            "cache_creation_input_tokens": 3,
            "cache_read_input_tokens": 5,
        },
        "modelUsage": {"model": {"contextWindow": value}},
    }
    for payload in (data, {}, {"usage": value, "modelUsage": value}):
        result = claude.parse_agent_output(output(payload))
        assert result.context_tokens is None and result.context_window is None
    event = {"type": "turn.completed", "usage": data["usage"]}
    assert codex.parse_codex_output(output(event)).context_tokens is None


def test_codex_usage():
    usage = {"input_tokens": 123, "cached_input_tokens": 100}
    event = {"type": "turn.completed", "usage": usage}
    result = codex.parse_codex_output(output(event))
    assert result.context_tokens == 123 and result.context_window is None
    usage["context_window"] = 500
    assert codex.parse_codex_output(output(event)).context_window == 500
