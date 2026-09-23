"""Idle-gate settings surfaced to the renderer for the GPT-Live billed-session lifecycle.

GPT-Live bills per open second (including both-sides-silent time), so the desktop closes
the session after a sustained lull and reopens it on speech. ``resolve_gpt_live_status``
carries ``voice.gpt_live.idle_gate`` (default on) and the clamped ``idle_silence_ms``
(default 3 minutes — weighed against the vendor's 15-second session-creation charge).
"""

from tools import voice_live


class TestIdleGateConfig:
    def test_defaults_on_with_three_minute_window(self, monkeypatch):
        monkeypatch.setattr(voice_live, "_live_section", lambda voice=None: {})

        config = voice_live.idle_gate_config()

        assert config == {"enabled": True, "silence_ms": 180_000}

    def test_disabled_and_custom_window_flow_through(self, monkeypatch):
        monkeypatch.setattr(
            voice_live,
            "_live_section",
            lambda voice=None: {"idle_gate": False, "idle_silence_ms": 600_000},
        )

        config = voice_live.idle_gate_config()

        assert config == {"enabled": False, "silence_ms": 600_000}

    def test_window_is_clamped_away_from_session_churn(self, monkeypatch):
        """A too-short window would lose money (15 s creation charge per reopen) and a
        too-long one keeps a billed session open for hours."""
        monkeypatch.setattr(voice_live, "_live_section", lambda voice=None: {"idle_silence_ms": 5})

        assert voice_live.idle_gate_config()["silence_ms"] == voice_live.MIN_IDLE_SILENCE_MS

        monkeypatch.setattr(
            voice_live, "_live_section", lambda voice=None: {"idle_silence_ms": 99_999_999}
        )

        assert voice_live.idle_gate_config()["silence_ms"] == voice_live.MAX_IDLE_SILENCE_MS

    def test_garbage_window_falls_back_to_the_default(self, monkeypatch):
        monkeypatch.setattr(voice_live, "_live_section", lambda voice=None: {"idle_silence_ms": "soon"})

        assert voice_live.idle_gate_config()["silence_ms"] == voice_live.DEFAULT_IDLE_SILENCE_MS

    def test_status_payload_carries_the_gate_settings(self, monkeypatch):
        monkeypatch.setattr(voice_live, "_live_section", lambda voice=None: {"idle_silence_ms": 240_000})
        monkeypatch.setattr(voice_live, "_resolve_credentials", lambda live: ("sk-test", voice_live.DEFAULT_LIVE_BASE_URL))

        status = voice_live.resolve_gpt_live_status()

        assert status["idle_gate"] == {"enabled": True, "silence_ms": 240_000}
        # Non-secret verdict: the key never reaches the client payload.
        assert "sk-test" not in str(status)