"""Regression tests for structured reasoning-only length truncations.

OpenAI-compatible providers such as GLM can return reasoning_content or
reasoning_details with an empty visible content field and finish_reason=length.
That response must take the existing thinking-budget terminal path instead of
starting an unbounded text continuation, and its provider usage must still be
recorded before recovery exits.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from hermes_constants import FINISH_REASON_LENGTH


@pytest.fixture()
def loop_agent():
    from run_agent import AIAgent

    with (
        patch("model_tools.get_tool_definitions", return_value=[]),
        patch("model_tools.check_toolset_requirements", return_value={}),
        patch("agent.process_bootstrap.OpenAI"),
    ):
        agent = AIAgent(
            api_key="test-key-1234567890",
            base_url="https://openrouter.ai/api/v1",
            quiet_mode=True,
            skip_context_files=True,
            skip_memory=True,
        )
        agent.client = MagicMock()
        agent._cached_system_prompt = "You are helpful."
        agent._use_prompt_caching = False
        agent.compression_enabled = False
        agent.save_trajectories = False
        return agent


def _structured_reasoning_length_response(field: str):
    message = SimpleNamespace(content="", tool_calls=None)
    if field == "reasoning_content":
        message.reasoning_content = "The model spent the output budget thinking."
    else:
        message.reasoning_details = [
            {"type": "reasoning.summary", "summary": "The model spent the output budget thinking."}
        ]
    return SimpleNamespace(
        id=f"structured-{field}",
        model="test/model",
        choices=[SimpleNamespace(index=0, message=message, finish_reason=FINISH_REASON_LENGTH)],
        usage=SimpleNamespace(prompt_tokens=900, completion_tokens=200, total_tokens=1100),
    )


def _run(agent, message):
    with (
        patch.object(agent, "_persist_session"),
        patch.object(agent, "_save_trajectory"),
        patch.object(agent, "_cleanup_task_resources"),
    ):
        return agent.run_conversation(message)


def _usage_response(content: str, finish_reason: str, prompt: int, completion: int):
    message = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(
        id=f"usage-{finish_reason}-{prompt}",
        model="test/model",
        choices=[SimpleNamespace(index=0, message=message, finish_reason=finish_reason)],
        usage=SimpleNamespace(
            prompt_tokens=prompt,
            completion_tokens=completion,
            total_tokens=prompt + completion,
        ),
    )


@pytest.mark.parametrize("field", ["reasoning_content", "reasoning_details"])
def test_structured_reasoning_only_length_aborts_and_records_usage(loop_agent, field):
    loop_agent.client.chat.completions.create.side_effect = [
        _structured_reasoning_length_response(field),
    ]

    result = _run(loop_agent, "write me a long report")

    assert result["completed"] is False
    assert result["partial"] is True
    assert "Thinking Budget Exhausted" in (result["final_response"] or "")
    assert loop_agent.client.chat.completions.create.call_count == 1
    assert loop_agent.session_api_calls == 1
    assert loop_agent.session_prompt_tokens == 900
    assert loop_agent.session_completion_tokens == 200
    assert loop_agent.session_total_tokens == 1100


def test_length_recovery_counts_usage_once_for_each_provider_response(loop_agent):
    loop_agent.client.chat.completions.create.side_effect = [
        _usage_response("partial answer", FINISH_REASON_LENGTH, 900, 200),
        _usage_response("complete answer", "stop", 120, 40),
    ]

    result = _run(loop_agent, "write me a long report")

    assert result["completed"] is True
    assert result["final_response"] == "partial answer\ncomplete answer"
    assert loop_agent.client.chat.completions.create.call_count == 2
    assert loop_agent.session_api_calls == 2
    assert loop_agent.session_prompt_tokens == 1020
    assert loop_agent.session_completion_tokens == 240
    assert loop_agent.session_total_tokens == 1260
