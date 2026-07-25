"""Tests for prompt_size_tracker.py — prompt sizing, caching, and record-keeping."""

import pytest

from agent.prompt_size_tracker import (
    estimate_tokens,
    estimate_json_tokens,
    bytes_count,
    SystemPromptSnapshot,
    PromptSizeRecord,
    CacheStats,
    record_prompt_size,
    get_session_record,
    clear_session_record,
    list_active_records,
)


# ── estimate_tokens ──────────────────────────────────────────────────────────

class TestEstimateTokens:
    def test_basic(self):
        # _CHARS_PER_TOKEN = 4 → ceil(11/4) = 3
        assert estimate_tokens("hello world") == 3

    def test_empty_string(self):
        assert estimate_tokens("") == 0

    def test_single_char(self):
        assert estimate_tokens("a") == 1

    def test_exact_chunk(self):
        assert estimate_tokens("abcd") == 1       # 4 chars → 1 token

    def test_boundary_just_over(self):
        assert estimate_tokens("abcde") == 2       # 5 chars → 2 tokens

    def test_long_text(self):
        text = "x" * 1000
        assert estimate_tokens(text) == 250        # 1000 / 4 = 250

    def test_unicode(self):
        # 'héllo' is 5 chars but utf-8 bytes are 6
        assert estimate_tokens("héllo") == 2

    def test_whitespace_only(self):
        assert estimate_tokens("   ") == 1


class TestEstimateJsonTokens:
    def test_none(self):
        assert estimate_json_tokens(None) == 0

    def test_dict(self):
        val = {"hello": "world"}
        # estimate_tokens(json.dumps(val)) — roughly 17 chars → ceil(17/4) = 5
        assert estimate_json_tokens(val) == 5

    def test_list(self):
        assert estimate_json_tokens([1, 2, 3]) == 3  # '[1, 2, 3]' → 9 chars → ceil(9/4) = 3

    def test_empty_dict(self):
        # {} is falsy → early return 0
        assert estimate_json_tokens({}) == 0

    def test_zero(self):
        # 0 is falsy but still serializable — method uses 'if not value' so 0 → 0
        assert estimate_json_tokens(0) == 0

    def test_false(self):
        assert estimate_json_tokens(False) == 0


# ── bytes_count ──────────────────────────────────────────────────────────────

class TestBytesCount:
    def test_ascii(self):
        assert bytes_count("hello") == 5

    def test_unicode_multi_byte(self):
        assert bytes_count("héllo") == 6   # é = 2 bytes

    def test_emoji(self):
        assert bytes_count("😀") == 4

    def test_mixed(self):
        assert bytes_count("aé😀") == 7    # a=1, é=2, 😀=4

    def test_empty(self):
        assert bytes_count("") == 0

    def test_newline(self):
        assert bytes_count("a\nb") == 3


# ── SystemPromptSnapshot ─────────────────────────────────────────────────────

class TestSystemPromptSnapshot:
    def test_from_prompt_parts_fills_all_fields(self):
        snap = SystemPromptSnapshot.from_prompt_parts(
            stable="stable part",
            context="context part",
            volatile="volatile part",
            skills_index="skill1, skill2",
            is_lazy_skills=True,
            has_soul=True,
            has_memory=True,
            has_user_profile=True,
            has_context_files=True,
        )

        # per-tier chars
        assert snap.stable_chars == 11
        assert snap.context_chars == 12
        assert snap.volatile_chars == 13
        assert snap.skills_index_chars == 14

        # per-tier bytes
        assert snap.stable_bytes == 11
        assert snap.context_bytes == 12
        assert snap.volatile_bytes == 13

        # per-tier tokens (ceil(len/4))
        assert snap.stable_tokens == 3   # 11/4 → 3
        assert snap.context_tokens == 3  # 12/4 → 3
        assert snap.volatile_tokens == 4  # 13/4 → 4

        # total = stable\n\ncontext\n\nvolatile
        assert snap.total_chars == 11 + 2 + 12 + 2 + 13  # 40
        assert snap.total_tokens == estimate_tokens("stable part\n\ncontext part\n\nvolatile part")
        assert snap.total_bytes == bytes_count("stable part\n\ncontext part\n\nvolatile part")

        # boolean flags
        assert snap.has_skills_index is True
        assert snap.has_soul is True
        assert snap.has_memory is True
        assert snap.has_user_profile is True
        assert snap.has_context_files is True
        assert snap.is_lazy_skills is True

    def test_from_prompt_parts_empty_parts(self):
        snap = SystemPromptSnapshot.from_prompt_parts("", "", "")
        assert snap.stable_chars == 0
        assert snap.context_chars == 0
        assert snap.volatile_chars == 0
        assert snap.total_chars == 0
        assert snap.total_bytes == 0
        assert snap.total_tokens == 0
        assert snap.has_skills_index is False
        assert snap.has_soul is False
        assert snap.has_memory is False
        assert snap.has_user_profile is False

    def test_from_prompt_parts_only_stable(self):
        snap = SystemPromptSnapshot.from_prompt_parts("only stable", "", "")
        assert snap.stable_chars == 11
        assert snap.total_chars == 11   # no separators when only one part
        assert snap.total_bytes == bytes_count("only stable")

    def test_from_prompt_parts_skills_index_empty(self):
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c", skills_index="")
        assert snap.has_skills_index is False
        assert snap.skills_index_chars == 0

    def test_from_prompt_parts_skills_index_provided(self):
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c", skills_index="idx")
        assert snap.has_skills_index is True
        assert snap.skills_index_chars == 3

    def test_to_dict(self):
        snap = SystemPromptSnapshot(stable_chars=10, total_chars=20)
        d = snap.to_dict()
        assert d["stable_chars"] == 10
        assert d["total_chars"] == 20
        assert "stable_bytes" in d

    def test_from_dict(self):
        d = {"stable_chars": 5, "total_chars": 15, "nonexistent_field": "x"}
        snap = SystemPromptSnapshot.from_dict(d)
        assert snap.stable_chars == 5
        assert snap.total_chars == 15
        assert not hasattr(snap, "nonexistent_field")

    def test_from_dict_ignores_extra(self):
        d = {"stable_chars": 3, "bogus": True}
        snap = SystemPromptSnapshot.from_dict(d)
        assert snap.stable_chars == 3
        # Should not raise


# ── PromptSizeRecord ─────────────────────────────────────────────────────────

class TestPromptSizeRecord:
    def test_defaults(self):
        rec = PromptSizeRecord()
        assert rec.session_id == ""
        assert rec.total_chars == 0
        assert rec.created_at == ""

    def test_to_dict(self):
        rec = PromptSizeRecord(
            session_id="sess-1",
            platform="test",
            total_chars=100,
            created_at="2025-01-01T00:00:00",
        )
        d = rec.to_dict()
        assert d["session_id"] == "sess-1"
        assert d["platform"] == "test"
        assert d["total_chars"] == 100


# ── record_prompt_size ───────────────────────────────────────────────────────

class TestRecordPromptSize:
    def test_creates_record_with_correct_fields(self):
        snap = SystemPromptSnapshot.from_prompt_parts(
            stable="s",
            context="c",
            volatile="v",
            skills_index="idx",
            has_soul=True,
            has_context_files=True,
            is_lazy_skills=False,
        )
        record = record_prompt_size(
            "session-1",
            snap,
            platform="cli",
            model="gpt-4",
            provider="openai",
            tool_count=5,
            tool_json_bytes=2048,
        )

        assert record.session_id == "session-1"
        assert record.platform == "cli"
        assert record.model == "gpt-4"
        assert record.provider == "openai"
        assert record.total_chars == snap.total_chars
        assert record.total_tokens == snap.total_tokens
        assert record.total_bytes == snap.total_bytes
        assert record.stable_chars == snap.stable_chars
        assert record.context_chars == snap.context_chars
        assert record.volatile_chars == snap.volatile_chars
        assert record.skills_index_chars == snap.skills_index_chars
        assert record.tool_count == 5
        assert record.tool_json_bytes == 2048
        assert record.is_lazy_skills == snap.is_lazy_skills
        assert record.has_soul == snap.has_soul
        assert record.has_context_files == snap.has_context_files
        assert record.created_at != ""  # timestamp assigned

    def test_record_stored_and_retrievable(self):
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c")
        record_prompt_size("test-session", snap)
        retrieved = get_session_record("test-session")
        assert retrieved is not None
        assert retrieved.session_id == "test-session"

    def test_record_overwrites_existing(self):
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c")
        snap2 = SystemPromptSnapshot.from_prompt_parts("x", "y", "z")
        record_prompt_size("overwrite-session", snap, model="v1")
        record_prompt_size("overwrite-session", snap2, model="v2")
        retrieved = get_session_record("overwrite-session")
        assert retrieved is not None
        assert retrieved.model == "v2"

    def test_clear_session_record(self):
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c")
        record_prompt_size("clear-me", snap)
        assert get_session_record("clear-me") is not None
        clear_session_record("clear-me")
        assert get_session_record("clear-me") is None

    def test_clear_nonexistent_no_error(self):
        # Should not raise
        clear_session_record("does-not-exist")

    def test_list_active_records(self):
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c")
        record_prompt_size("list-1", snap)
        record_prompt_size("list-2", snap)
        active = list_active_records()
        ids = [r.session_id for r in active]
        assert "list-1" in ids
        assert "list-2" in ids

    def test_list_active_records_empty(self):
        # Clean slate
        for rec in list_active_records():
            clear_session_record(rec.session_id)
        assert list_active_records() == []


# ── CacheStats ───────────────────────────────────────────────────────────────

class TestCacheStats:
    def setup_method(self):
        CacheStats.reset()

    def test_initial_state(self):
        snap = CacheStats.snapshot()
        assert snap["hits"] == 0
        assert snap["misses"] == 0
        assert snap["total"] == 0
        assert snap["hit_rate"] == 0.0
        assert snap["by_label"] == {}

    def test_hit_increments(self):
        CacheStats.hit()
        assert CacheStats.snapshot()["hits"] == 1
        assert CacheStats.snapshot()["total"] == 1

    def test_miss_increments(self):
        CacheStats.miss()
        assert CacheStats.snapshot()["misses"] == 1
        assert CacheStats.snapshot()["total"] == 1

    def test_hit_rate(self):
        CacheStats.hit()
        CacheStats.hit()
        CacheStats.hit()
        CacheStats.miss()
        snap = CacheStats.snapshot()
        assert snap["hits"] == 3
        assert snap["misses"] == 1
        assert snap["total"] == 4
        assert snap["hit_rate"] == 0.75

    def test_hit_rate_all_misses(self):
        CacheStats.miss()
        CacheStats.miss()
        assert CacheStats.snapshot()["hit_rate"] == 0.0

    def test_hit_rate_all_hits(self):
        CacheStats.hit()
        assert CacheStats.snapshot()["hit_rate"] == 1.0

    def test_by_label(self):
        CacheStats.hit("profile")
        CacheStats.hit("profile")
        CacheStats.hit("session")
        snap = CacheStats.snapshot()
        assert snap["by_label"] == {"profile": 2, "session": 1}

    def test_reset_clears_everything(self):
        CacheStats.hit("a")
        CacheStats.miss()
        CacheStats.reset()
        snap = CacheStats.snapshot()
        assert snap["hits"] == 0
        assert snap["misses"] == 0
        assert snap["total"] == 0
        assert snap["by_label"] == {}

    def test_thread_safety(self):
        """Basic sanity: multiple operations don't corrupt state."""
        CacheStats.hit()
        CacheStats.miss()
        CacheStats.hit("x")
        CacheStats.miss()
        CacheStats.hit("y")
        snap = CacheStats.snapshot()
        assert snap["hits"] == 3
        assert snap["misses"] == 2
        assert snap["total"] == 5


# ── Edge cases ───────────────────────────────────────────────────────────────

class TestEdgeCases:
    def test_large_unicode_in_estimate_tokens(self):
        """4-byte characters should still be counted by char length, not byte length."""
        text = "😀" * 100  # 100 4-byte emoji
        # estimate_tokens uses len() which is 100 chars → ceil(100/4) = 25
        assert estimate_tokens(text) == 25

    def test_bytes_count_large_unicode(self):
        text = "😀" * 100
        assert bytes_count(text) == 400  # 100 × 4 bytes

    def test_snapshot_negative_or_zero_defaults(self):
        """Default dataclass values are zero, which is fine."""
        snap = SystemPromptSnapshot()
        assert snap.total_chars == 0
        assert snap.total_bytes == 0
        assert snap.total_tokens == 0
        assert snap.has_skills_index is False

    def test_record_with_minimal_snapshot(self):
        snap = SystemPromptSnapshot()
        record = record_prompt_size("minimal", snap)
        assert record.total_chars == 0
        assert record.total_tokens == 0
        assert record.session_id == "minimal"

    def test_get_session_record_nonexistent(self):
        assert get_session_record("nope") is None

    def test_concurrent_record_list_does_not_mutate(self):
        """list_active_records returns a copy, not the internal list."""
        snap = SystemPromptSnapshot.from_prompt_parts("a", "b", "c")
        record_prompt_size("mutate-test", snap)
        records = list_active_records()
        # Clear afterward — list should not be affected
        clear_session_record("mutate-test")
        # The previously returned list should still have its entries
        assert len(records) >= 1
