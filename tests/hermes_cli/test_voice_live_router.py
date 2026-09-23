import asyncio
import json

import pytest
from hermes_state import SessionDB


@pytest.fixture(autouse=True)
def _restore_process_scope_state():
    """``_config_profile_scope``/``launch_secret_scope`` can freeze the launch-env
    snapshot (one-way process state); restore it so sibling suites are unaffected."""
    import agent.secret_scope as secret_scope
    from tui_gateway import launch_profile_policy

    was_active = secret_scope.is_multiplex_active()
    snapshot = launch_profile_policy._snapshot
    try:
        yield
    finally:
        secret_scope.set_multiplex_active(was_active)
        launch_profile_policy._snapshot = snapshot


class _ExplodingScope(dict):
    def get(self, name, default=None):
        raise RuntimeError("resolver boom")


# ── Missing project_id → 400 ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_voice_live_session_missing_project_id_400(monkeypatch, tmp_path):
    from hermes_cli.web_routers.audio import create_voice_live_session
    from hermes_cli.web_models import VoiceLiveSessionRequest
    from fastapi import HTTPException

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / ".hermes"))
    (tmp_path / ".hermes").mkdir()

    async def _run_config_scoped(profile, fn):
        return fn()

    monkeypatch.setattr(
        "hermes_cli.web_routers.audio._run_config_scoped",
        _run_config_scoped)

    req = VoiceLiveSessionRequest(sdp="v=0\r\n...", project_id="", history=None)
    with pytest.raises(HTTPException) as excinfo:
        await create_voice_live_session(req, profile=None)
    assert excinfo.value.status_code == 400
    assert "project_id" in excinfo.value.detail


# ── Park + dequeue once ──────────────────────────────────────────────────────


def test_router_park_and_dequeue_once(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    db.park_voice_live_result(
        project_id="projA", session_id="sess1", correlation_id="corr1",
        revision=1, result_json=json.dumps({"text": "hi"}))
    row = db.dequeue_parked_voice_live_result(
        project_id="projA", session_id="sess1", correlation_id="corr1")
    assert row is not None
    assert row["correlation_id"] == "corr1"
    # Delivered exactly once.
    assert db.dequeue_parked_voice_live_result(
        project_id="projA", session_id="sess1", correlation_id="corr1") is None
    db.close()


# ── Cross-project mismatch returns no data ───────────────────────────────────


def test_router_cross_project_mismatch_returns_no_data(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    db.park_voice_live_result(
        project_id="projA", session_id="sess1", correlation_id="corr1",
        revision=1, result_json=json.dumps({"text": "secret"}))
    # Different project: no data.
    row = db.dequeue_parked_voice_live_result(
        project_id="projB", session_id="sess1", correlation_id="corr1")
    assert row is None
    # Original still deliverable (not claimed).
    row = db.dequeue_parked_voice_live_result(
        project_id="projA", session_id="sess1")
    assert row is not None
    db.close()


# ── Usage seconds surfaced + receipt logged ───────────────────────────────────


def test_router_usage_receipt_logged_and_surfaced(caplog):
    from tools.voice_live import (
        log_voice_live_usage_receipt, voice_live_last_usage_receipt,
        BILLABLE_COST_PER_MIN)
    caplog.set_level("INFO")
    r = log_voice_live_usage_receipt(120.0, project_id="projA")
    assert r["billable"] is True
    assert r["usage_seconds"] == 120.0
    assert r["cost_per_min"] == BILLABLE_COST_PER_MIN
    assert r["project_id"] == "projA"
    # Logged at INFO.
    assert any("usage receipt" in rec.message for rec in caplog.records)
    # Surfaced.
    last = voice_live_last_usage_receipt()
    assert last["billable"] is True
    assert last["usage_seconds"] == 120.0


def test_router_status_reports_active_project_and_usage(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    db.register_voice_live_session(
        connection_id="conn1", project_id="projA", active_correlation_id="corr1")
    assert db.active_voice_live_project() == "projA"
    binding = db.voice_live_binding_for_connection("conn1")
    assert binding is not None
    assert binding["project_id"] == "projA"
    assert binding["active_correlation_id"] == "corr1"
    # Pending result existence probe.
    assert db.has_pending_parked_result(project_id="projA", session_id="sess1") is False
    db.park_voice_live_result(
        project_id="projA", session_id="sess1", correlation_id="corr1",
        revision=1, result_json=json.dumps({"text": "hi"}))
    assert db.has_pending_parked_result(project_id="projA", session_id="sess1") is True
    db.close()
