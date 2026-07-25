"""Lazy skill retrieval via a cheap auxiliary LLM.

Instead of injecting the full skill catalogue into the system prompt, the
main model receives only a minimal ``skill_search`` tool.  When the model
calls it, this module:

1. Builds a lightweight catalogue of skill names + descriptions + tags
   (cached on disk, same manifest strategy as ``build_skills_system_prompt``).
2. Sends the catalogue + the task query to a cheap auxiliary LLM
   (``auxiliary.skill_retrieval`` in config, falling back to the standard
   auxiliary resolution chain).
3. Parses the top-K skill IDs with confidence scores.
4. Returns the IDs so the caller (or the model) can ``skill_view`` them.

All retrieval happens **outside** the main model's context — the catalogue
and the auxiliary LLM's response never enter the system prompt.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from hermes_constants import get_hermes_home, get_skills_dir
from agent.skill_utils import (
    extract_skill_conditions,
    extract_skill_description,
    get_all_skills_dirs,
    get_disabled_skill_names,
    iter_skill_index_files,
    parse_frontmatter,
    skill_matches_environment,
    skill_matches_platform,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

DEFAULT_TOP_K = 3
MAX_TOP_K = 10

_CATALOGUE_CACHE: Optional[List[dict]] = None
_CATALOGUE_CACHE_LOCK = threading.Lock()
_CATALOGUE_MANIFEST_PATH = get_hermes_home() / ".skill_retrieval_catalogue.json"

# Per-task result cache: (task_text) -> [ {skill_id, confidence}, ... ]
_RETRIEVAL_CACHE: "OrderedDict[str, List[dict]]" = OrderedDict()
_RETRIEVAL_CACHE_MAX = 64
_RETRIEVAL_CACHE_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# Catalogue builder
# ---------------------------------------------------------------------------

def _build_catalogue_manifest() -> dict[str, list[int]]:
    """Build an mtime/size manifest of all SKILL.md files across skill dirs."""
    manifest: dict[str, list[int]] = {}
    for skills_dir in get_all_skills_dirs():
        if not skills_dir.exists():
            continue
        base = str(skills_dir) + "/"
        prefix_len = len(base)
        for root, _dirs, files in os.walk(str(skills_dir), followlinks=True):
            if "SKILL.md" not in files:
                continue
            path = os.path.join(root, "SKILL.md")
            try:
                st = os.stat(path)
            except OSError:
                continue
            manifest[path[prefix_len:]] = [st.st_mtime_ns, st.st_size]
    return manifest


def _build_catalogue_entry(
    skill_file: Path,
    skills_dir: Path,
    frontmatter: dict,
    description: str,
) -> Optional[dict]:
    """Build a serialisable catalogue entry for one skill."""
    rel_path = skill_file.relative_to(skills_dir)
    parts = rel_path.parts
    if len(parts) >= 2:
        skill_name = parts[-2]
        category = "/".join(parts[:-2]) if len(parts) > 2 else parts[0]
    else:
        category = "general"
        skill_name = skill_file.parent.name

    # Extract tags from metadata.hermes.tags or top-level tags
    tags: list[str] = []
    metadata = frontmatter.get("metadata") or {}
    if isinstance(metadata, dict):
        hermes_meta = metadata.get("hermes") or {}
        if isinstance(hermes_meta, dict):
            tags = [str(t) for t in (hermes_meta.get("tags") or []) if t]
    if not tags:
        tags = [str(t) for t in (frontmatter.get("tags") or []) if t]

    return {
        "skill_id": str(frontmatter.get("name", skill_name)),
        "category": category,
        "description": description,
        "tags": tags,
    }


def build_skill_catalogue() -> List[dict]:
    """Build (or return cached) the lightweight skill catalogue.

    Each entry is ``{skill_id, category, description, tags}`` — enough for
    a cheap LLM to rank relevance without loading any SKILL.md bodies.
    The catalogue is cached in-process and on disk (validated by manifest).
    """
    global _CATALOGUE_CACHE

    with _CATALOGUE_CACHE_LOCK:
        if _CATALOGUE_CACHE is not None:
            return _CATALOGUE_CACHE

    skills_dirs = get_all_skills_dirs()
    if not any(d.exists() for d in skills_dirs):
        _CATALOGUE_CACHE = []
        return []

    # Try disk cache
    manifest = _build_catalogue_manifest()
    cached = _load_cached_catalogue(manifest)
    if cached is not None:
        with _CATALOGUE_CACHE_LOCK:
            _CATALOGUE_CACHE = cached
        return cached

    # Cold build
    disabled = get_disabled_skill_names()
    entries: list[dict] = []
    seen_ids: set[str] = set()

    for skills_dir in skills_dirs:
        if not skills_dir.exists():
            continue
        for skill_file in iter_skill_index_files(skills_dir, "SKILL.md"):
            try:
                raw = skill_file.read_text(encoding="utf-8")
                frontmatter, _ = parse_frontmatter(raw)
                if not skill_matches_platform(frontmatter):
                    continue
                if not skill_matches_environment(frontmatter):
                    continue
                entry = _build_catalogue_entry(
                    skill_file, skills_dir, frontmatter,
                    extract_skill_description(frontmatter),
                )
                if entry is None:
                    continue
                sid = entry["skill_id"]
                if sid in seen_ids or sid in disabled:
                    continue
                seen_ids.add(sid)
                entries.append(entry)
            except Exception as e:
                logger.debug("Error reading skill %s: %s", skill_file, e)

    # Persist to disk
    try:
        from utils import atomic_json_write
        atomic_json_write(
            _CATALOGUE_MANIFEST_PATH,
            {"manifest": manifest, "entries": entries},
        )
    except Exception as e:
        logger.debug("Could not write skill retrieval catalogue: %s", e)

    with _CATALOGUE_CACHE_LOCK:
        _CATALOGUE_CACHE = entries
    return entries


def _load_cached_catalogue(current_manifest: dict) -> Optional[List[dict]]:
    """Load the disk-cached catalogue if the manifest still matches."""
    if not _CATALOGUE_MANIFEST_PATH.exists():
        return None
    try:
        data = json.loads(_CATALOGUE_MANIFEST_PATH.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    if data.get("manifest") != current_manifest:
        return None
    entries = data.get("entries")
    if not isinstance(entries, list):
        return None
    return entries


def invalidate_catalogue_cache() -> None:
    """Drop the in-process catalogue cache."""
    global _CATALOGUE_CACHE
    with _CATALOGUE_CACHE_LOCK:
        _CATALOGUE_CACHE = None


# ---------------------------------------------------------------------------
# Auxiliary LLM retrieval
# ---------------------------------------------------------------------------

_RETRIEVAL_PROMPT = """You are a skill-retrieval assistant. Given a task and a catalogue of skills (name, description, tags), select the most relevant skills.

Return ONLY a JSON array of objects with "skill_id" and "confidence" (0.0–1.0). No explanation, no markdown fences.

Rules:
- Pick at most {top_k} skills, ordered by relevance.
- Confidence 1.0 = directly required, 0.7 = likely useful, 0.3 = tangentially related.
- If no skills are relevant, return [].

Catalogue:
{catalogue}

Task: {task}"""


def _format_catalogue_for_llm(entries: List[dict]) -> str:
    """Compact JSON for the auxiliary LLM — only id/description/tags."""
    compact = [
        {
            "id": e["skill_id"],
            "desc": e.get("description", ""),
            "tags": e.get("tags", []),
        }
        for e in entries
    ]
    return json.dumps(compact, ensure_ascii=False)


def _parse_llm_response(text: str, valid_ids: set[str], top_k: int) -> List[dict]:
    """Parse the auxiliary LLM response into ranked skill IDs."""
    # Strip markdown fences if present
    text = text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-z]*\n?", "", text)
        text = re.sub(r"\n?```$", "", text)
        text = text.strip()

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        # Try to find a JSON array in the text
        match = re.search(r"\[.*\]", text, re.DOTALL)
        if not match:
            return []
        try:
            parsed = json.loads(match.group())
        except json.JSONDecodeError:
            return []

    if not isinstance(parsed, list):
        return []

    results: list[dict] = []
    seen: set[str] = set()
    for item in parsed:
        if not isinstance(item, dict):
            continue
        skill_id = str(item.get("skill_id") or item.get("id") or "").strip()
        if not skill_id or skill_id not in valid_ids or skill_id in seen:
            continue
        seen.add(skill_id)
        try:
            confidence = float(item.get("confidence", 0.5))
        except (TypeError, ValueError):
            confidence = 0.5
        confidence = max(0.0, min(1.0, confidence))
        results.append({"skill_id": skill_id, "confidence": confidence})
        if len(results) >= top_k:
            break

    return results


def search_skills(
    task: str,
    *,
    top_k: int = DEFAULT_TOP_K,
    available_tools: Optional[set[str]] = None,
    available_toolsets: Optional[set[str]] = None,
) -> List[dict]:
    """Retrieve the most relevant skill IDs for *task*.

    Uses a cheap auxiliary LLM to rank the skill catalogue.  Results are
    cached per task text to avoid repeating searches within a workflow.

    Returns a list of ``{"skill_id": str, "confidence": float}`` dicts,
    ordered by confidence descending, limited to *top_k*.
    """
    if not task or not task.strip():
        return []

    top_k = max(1, min(top_k, MAX_TOP_K))
    task_key = task.strip()[:500]  # bound cache key size

    # Check per-task cache
    with _RETRIEVAL_CACHE_LOCK:
        cached = _RETRIEVAL_CACHE.get(task_key)
        if cached is not None:
            _RETRIEVAL_CACHE.move_to_end(task_key)
            return cached[:top_k]

    entries = build_skill_catalogue()
    if not entries:
        return []

    valid_ids = {e["skill_id"] for e in entries}

    catalogue_text = _format_catalogue_for_llm(entries)
    prompt = _RETRIEVAL_PROMPT.format(
        top_k=top_k,
        catalogue=catalogue_text,
        task=task,
    )

    try:
        from agent.auxiliary_client import call_llm

        response = call_llm(
            task="skill_retrieval",
            messages=[{"role": "user", "content": prompt}],
            temperature=0.0,
            max_tokens=512,
        )
        raw_text = response.choices[0].message.content or "[]"
    except Exception as e:
        logger.warning("Skill retrieval LLM call failed: %s", e)
        return []

    results = _parse_llm_response(raw_text, valid_ids, top_k)

    # Cache the full result (up to MAX_TOP_K) so a later call with a
    # larger top_k doesn't need a new LLM round-trip.
    with _RETRIEVAL_CACHE_LOCK:
        _RETRIEVAL_CACHE[task_key] = results
        _RETRIEVAL_CACHE.move_to_end(task_key)
        while len(_RETRIEVAL_CACHE) > _RETRIEVAL_CACHE_MAX:
            _RETRIEVAL_CACHE.popitem(last=False)

    return results


def clear_retrieval_cache() -> None:
    """Drop the per-task retrieval result cache."""
    with _RETRIEVAL_CACHE_LOCK:
        _RETRIEVAL_CACHE.clear()
