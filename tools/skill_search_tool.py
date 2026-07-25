"""Skill search tool — minimal model-facing interface for lazy skill loading.

When lazy skill loading is enabled, the main model receives this tool instead
of the full skill catalogue in its system prompt.  The model calls
``skill_search`` with its task description; a cheap auxiliary LLM ranks the
skill catalogue and returns the top-K skill IDs with confidence scores.
The model then loads the relevant skills with ``skill_view``.
"""

import json
import logging

from tools.registry import registry

logger = logging.getLogger(__name__)


SKILL_SEARCH_SCHEMA = {
    "name": "skill_search",
    "description": (
        "Search for skills relevant to a task. Returns skill IDs with "
        "confidence scores — then load the full skill with skill_view(name). "
        "Use this first when you need a skill but aren't sure which one."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "task": {
                "type": "string",
                "description": "The task or question to find relevant skills for.",
            },
            "top_k": {
                "type": "integer",
                "description": "Maximum number of skills to return (default 3, max 10).",
            },
        },
        "required": ["task"],
    },
}


def _check_skill_search_requirements() -> bool:
    """Skill search is available whenever skills_list/skill_view are."""
    try:
        from tools.skills_tool import check_skills_requirements
        return check_skills_requirements()
    except Exception:
        return False


def skill_search(task: str, top_k: int = 3, task_id: str | None = None) -> str:
    """Search for skills relevant to a task using a cheap retrieval model.

    Returns a JSON string with matching skill IDs and confidence scores.
    The caller should then use ``skill_view(name)`` to load the full content
    of any relevant skills.
    """
    if not task or not task.strip():
        return json.dumps(
            {"success": True, "results": [], "message": "Empty task — no search performed."},
            ensure_ascii=False,
        )

    try:
        from agent.skill_retrieval import search_skills, DEFAULT_TOP_K, MAX_TOP_K

        effective_k = top_k if top_k and 1 <= top_k <= MAX_TOP_K else DEFAULT_TOP_K
        results = search_skills(task, top_k=effective_k)

        return json.dumps(
            {
                "success": True,
                "results": results,
                "count": len(results),
                "hint": "Load a skill with skill_view(name=\"<skill_id>\") to see full content.",
            },
            ensure_ascii=False,
        )
    except Exception as e:
        logger.warning("skill_search failed: %s", e)
        return json.dumps(
            {"success": False, "error": str(e), "results": []},
            ensure_ascii=False,
        )


registry.register(
    name="skill_search",
    toolset="skills",
    schema=SKILL_SEARCH_SCHEMA,
    handler=lambda args, **kw: skill_search(
        task=args.get("task", ""),
        top_k=args.get("top_k", 3),
        task_id=kw.get("task_id"),
    ),
    check_fn=_check_skill_search_requirements,
    emoji="🔍",
)
