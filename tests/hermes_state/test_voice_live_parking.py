import json

from hermes_state import SessionDB


def test_parked_result_dequeued_exactly_once(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    db.park_voice_live_result(
        project_id="p1", session_id="s1", correlation_id="d1",
        revision=1, result_json=json.dumps({"text": "hello"}))
    # First dequeue returns the row.
    row = db.dequeue_parked_voice_live_result(project_id="p1", session_id="s1")
    assert row is not None
    assert row["correlation_id"] == "d1"
    assert json.loads(row["result_json"]) == {"text": "hello"}
    # Second dequeue returns None (delivered exactly once).
    assert db.dequeue_parked_voice_live_result(project_id="p1", session_id="s1") is None
    db.close()


def test_cross_project_mismatch_returns_no_data(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    db.park_voice_live_result(
        project_id="p1", session_id="s1", correlation_id="d1",
        revision=1, result_json=json.dumps({"text": "hello"}))
    # Different project: no data returned (p2 != p1).
    assert db.dequeue_parked_voice_live_result(project_id="p2", session_id="s1") is None
    # Original is still deliverable (was not claimed).
    row = db.dequeue_parked_voice_live_result(project_id="p1", session_id="s1")
    assert row is not None
    db.close()


def test_revision_fence_drops_stale_row(tmp_path):
    db = SessionDB(tmp_path / "state.db")
    db.park_voice_live_result(
        project_id="p1", session_id="s1", correlation_id="d1",
        revision=1, result_json=json.dumps({"text": "old"}))
    # Client reopens with min_revision=5 (saw a newer result): stale row fenced.
    assert db.dequeue_parked_voice_live_result(
        project_id="p1", session_id="s1", min_revision=5) is None
    db.close()


def test_usage_receipt_logged_and_surfaced():
    from tools.voice_live import (
        log_voice_live_usage_receipt, voice_live_last_usage_receipt,
        BILLABLE_SECONDS_THRESHOLD, BILLABLE_COST_PER_MIN)
    # Below threshold: not billable.
    r = log_voice_live_usage_receipt(1.0, project_id="p1")
    assert r["billable"] is False
    assert r["usage_seconds"] == 1.0
    # Above threshold: billable, cost computed.
    r = log_voice_live_usage_receipt(120.0, project_id="p1")
    assert r["billable"] is True
    assert r["usage_seconds"] == 120.0
    assert r["cost_per_min"] == BILLABLE_COST_PER_MIN
    assert r["estimated_cost_usd"] == round((120.0 / 60.0) * BILLABLE_COST_PER_MIN, 4)
    # Last receipt surfaced.
    last = voice_live_last_usage_receipt()
    assert last["billable"] is True
    assert last["project_id"] == "p1"
