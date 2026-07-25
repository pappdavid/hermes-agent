"""Tests for lazy skill loading.

Proves:
- The full skill catalogue is absent from the system prompt when lazy_loading is enabled.
- Unrelated skill names/descriptions do not appear in the prompt.
- The lazy prompt is substantially smaller than the full prompt.
- Required skills remain retrievable via skill_search (catalogue + LLM mock).
- Per-task retrieval results are cached.
"""

import json
import pytest
from unittest.mock import patch, MagicMock


# =========================================================================
# System prompt — lazy vs full
# =========================================================================

class TestLazySkillsSystemPrompt:
    @pytest.fixture(autouse=True)
    def _clear_caches(self):
        from agent.prompt_builder import clear_skills_system_prompt_cache
        clear_skills_system_prompt_cache(clear_snapshot=True)
        yield
        clear_skills_system_prompt_cache(clear_snapshot=True)

    def test_lazy_prompt_excludes_catalogue(self, monkeypatch, tmp_path):
        """When lazy_loading is on, skill names/descriptions are absent."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        skills_dir = tmp_path / "skills" / "devops" / "docker-deploy"
        skills_dir.mkdir(parents=True)
        (skills_dir / "SKILL.md").write_text(
            "---\nname: docker-deploy\ndescription: Deploy containers with Docker\n---\n"
        )

        # Patch the config check to return True
        with patch(
            "agent.prompt_builder._is_lazy_loading_enabled",
            return_value=True,
        ):
            from agent.prompt_builder import build_skills_system_prompt
            result = build_skills_system_prompt()

        assert "docker-deploy" not in result
        assert "Deploy containers with Docker" not in result
        assert "available_skills" not in result
        assert "skill_search" in result
        assert "lazy loading" in result

    def test_full_prompt_includes_catalogue(self, monkeypatch, tmp_path):
        """When lazy_loading is off, the full index is present (control)."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        skills_dir = tmp_path / "skills" / "devops" / "docker-deploy"
        skills_dir.mkdir(parents=True)
        (skills_dir / "SKILL.md").write_text(
            "---\nname: docker-deploy\ndescription: Deploy containers with Docker\n---\n"
        )

        with patch(
            "agent.prompt_builder._is_lazy_loading_enabled",
            return_value=False,
        ):
            from agent.prompt_builder import build_skills_system_prompt
            result = build_skills_system_prompt()

        assert "docker-deploy" in result
        assert "Deploy containers with Docker" in result
        assert "available_skills" in result

    def test_lazy_prompt_much_smaller(self, monkeypatch, tmp_path):
        """The lazy prompt must be substantially smaller than the full prompt."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))

        # Create 50 skills with realistic descriptions
        for i in range(50):
            d = tmp_path / "skills" / "cat" / f"skill-{i}"
            d.mkdir(parents=True, exist_ok=True)
            (d / "SKILL.md").write_text(
                f"---\nname: skill-{i}\ndescription: Skill number {i} does a specific thing for the project\n---\n"
            )

        from agent.prompt_builder import build_skills_system_prompt

        with patch("agent.prompt_builder._is_lazy_loading_enabled", return_value=False):
            full_prompt = build_skills_system_prompt()

        with patch("agent.prompt_builder._is_lazy_loading_enabled", return_value=True):
            lazy_prompt = build_skills_system_prompt()

        full_tokens = len(full_prompt) // 4
        lazy_tokens = len(lazy_prompt) // 4

        # Lazy must be at least 5x smaller
        assert len(lazy_prompt) * 5 < len(full_prompt), (
            f"Lazy prompt ({len(lazy_prompt)} chars) is not 5x smaller "
            f"than full ({len(full_prompt)} chars)"
        )
        # And every skill name must be absent from lazy
        for i in range(50):
            assert f"skill-{i}" not in lazy_prompt

    def test_unrelated_skills_absent_from_lazy_prompt(self, monkeypatch, tmp_path):
        """Multiple unrelated skills are all absent from the lazy prompt."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))

        skills = [
            ("github", "pr-review", "Review pull requests"),
            ("mlops", "wandb-logging", "Log experiments to W&B"),
            ("research", "paper-search", "Find academic papers"),
            ("creative", "ascii-art", "Generate ASCII art"),
        ]
        for cat, name, desc in skills:
            d = tmp_path / "skills" / cat / name
            d.mkdir(parents=True)
            (d / "SKILL.md").write_text(
                f"---\nname: {name}\ndescription: {desc}\n---\n"
            )

        with patch("agent.prompt_builder._is_lazy_loading_enabled", return_value=True):
            from agent.prompt_builder import build_skills_system_prompt
            result = build_skills_system_prompt()

        for cat, name, desc in skills:
            assert name not in result, f"Skill '{name}' leaked into lazy prompt"
            assert desc not in result, f"Description '{desc}' leaked into lazy prompt"


# =========================================================================
# Skill catalogue builder
# =========================================================================

class TestSkillCatalogue:
    @pytest.fixture(autouse=True)
    def _clear_caches(self):
        from agent.skill_retrieval import (
            invalidate_catalogue_cache,
            clear_retrieval_cache,
        )
        invalidate_catalogue_cache()
        clear_retrieval_cache()
        yield
        invalidate_catalogue_cache()
        clear_retrieval_cache()

    def test_catalogue_contains_skills(self, monkeypatch, tmp_path):
        """The catalogue includes all installed skills."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))

        for name, desc in [("alpha", "Alpha skill"), ("beta", "Beta skill")]:
            d = tmp_path / "skills" / "general" / name
            d.mkdir(parents=True)
            (d / "SKILL.md").write_text(
                f"---\nname: {name}\ndescription: {desc}\n---\n"
            )

        from agent.skill_retrieval import build_skill_catalogue
        entries = build_skill_catalogue()

        ids = {e["skill_id"] for e in entries}
        assert "alpha" in ids
        assert "beta" in ids

    def test_catalogue_excludes_descriptions_of_other_skills(self, monkeypatch, tmp_path):
        """Catalogue entries contain only lightweight metadata, not SKILL.md bodies."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))

        d = tmp_path / "skills" / "general" / "my-skill"
        d.mkdir(parents=True)
        (d / "SKILL.md").write_text(
            "---\nname: my-skill\ndescription: Short desc\n---\n"
            "# My Skill\n\nLong body that should NOT be in the catalogue.\n"
        )

        from agent.skill_retrieval import build_skill_catalogue
        entries = build_skill_catalogue()

        assert len(entries) == 1
        assert entries[0]["skill_id"] == "my-skill"
        assert "Long body" not in json.dumps(entries)


# =========================================================================
# Retrieval search + caching
# =========================================================================

class TestSkillRetrieval:
    @pytest.fixture(autouse=True)
    def _clear_caches(self):
        from agent.skill_retrieval import (
            invalidate_catalogue_cache,
            clear_retrieval_cache,
        )
        invalidate_catalogue_cache()
        clear_retrieval_cache()
        yield
        invalidate_catalogue_cache()
        clear_retrieval_cache()

    def _make_skills(self, tmp_path):
        """Create a small skill set for retrieval tests."""
        skills = [
            ("github", "pr-review", "Review GitHub pull requests"),
            ("mlops", "wandb", "Log ML experiments to Weights & Biases"),
            ("research", "paper-search", "Find academic papers on arxiv"),
            ("creative", "ascii-art", "Generate ASCII art diagrams"),
        ]
        for cat, name, desc in skills:
            d = tmp_path / "skills" / cat / name
            d.mkdir(parents=True)
            (d / "SKILL.md").write_text(
                f"---\nname: {name}\ndescription: {desc}\n---\n"
            )

    def test_search_returns_relevant_skills(self, monkeypatch, tmp_path):
        """skill_search returns the skills the auxiliary LLM picks."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        self._make_skills(tmp_path)

        mock_response = MagicMock()
        mock_response.choices = [
            MagicMock(message=MagicMock(content=json.dumps([
                {"skill_id": "pr-review", "confidence": 0.9},
                {"skill_id": "paper-search", "confidence": 0.6},
            ])))
        ]

        with patch("agent.auxiliary_client.call_llm", return_value=mock_response):
            from agent.skill_retrieval import search_skills
            results = search_skills("review a pull request and find related papers")

        ids = [r["skill_id"] for r in results]
        assert "pr-review" in ids
        assert "paper-search" in ids
        assert all(0.0 <= r["confidence"] <= 1.0 for r in results)

    def test_search_limits_to_top_k(self, monkeypatch, tmp_path):
        """Results are limited to top_k."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        self._make_skills(tmp_path)

        mock_response = MagicMock()
        mock_response.choices = [
            MagicMock(message=MagicMock(content=json.dumps([
                {"skill_id": "pr-review", "confidence": 0.9},
                {"skill_id": "wandb", "confidence": 0.8},
                {"skill_id": "paper-search", "confidence": 0.7},
                {"skill_id": "ascii-art", "confidence": 0.5},
            ])))
        ]

        with patch("agent.auxiliary_client.call_llm", return_value=mock_response):
            from agent.skill_retrieval import search_skills
            results = search_skills("task", top_k=2)

        assert len(results) <= 2

    def test_search_caches_per_task(self, monkeypatch, tmp_path):
        """Repeated searches with the same task don't call the LLM twice."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        self._make_skills(tmp_path)

        mock_response = MagicMock()
        mock_response.choices = [
            MagicMock(message=MagicMock(content=json.dumps([
                {"skill_id": "pr-review", "confidence": 0.9},
            ])))
        ]

        mock_call = MagicMock(return_value=mock_response)
        with patch("agent.auxiliary_client.call_llm", mock_call):
            from agent.skill_retrieval import search_skills
            search_skills("review a PR")
            search_skills("review a PR")

        assert mock_call.call_count == 1

    def test_search_excludes_invalid_skill_ids(self, monkeypatch, tmp_path):
        """IDs not in the catalogue are filtered out."""
        monkeypatch.setenv("HERMES_HOME", str(tmp_path))
        self._make_skills(tmp_path)

        mock_response = MagicMock()
        mock_response.choices = [
            MagicMock(message=MagicMock(content=json.dumps([
                {"skill_id": "pr-review", "confidence": 0.9},
                {"skill_id": "nonexistent-skill", "confidence": 0.8},
            ])))
        ]

        with patch("agent.auxiliary_client.call_llm", return_value=mock_response):
            from agent.skill_retrieval import search_skills
            results = search_skills("review a PR")

        ids = [r["skill_id"] for r in results]
        assert "pr-review" in ids
        assert "nonexistent-skill" not in ids

    def test_empty_task_returns_empty(self):
        """An empty task string returns no results without calling the LLM."""
        from agent.skill_retrieval import search_skills
        assert search_skills("") == []
        assert search_skills("   ") == []


# =========================================================================
# Separate retrieval model config
# =========================================================================

class TestSkillRetrievalConfig:
    """Verify auxiliary.skill_retrieval has its own config block, independent
    of the main chat model, so a cheap retrieval model can be configured."""

    def test_skill_retrieval_in_default_config(self):
        """DEFAULT_CONFIG must include auxiliary.skill_retrieval."""
        from hermes_cli.config import DEFAULT_CONFIG
        aux = DEFAULT_CONFIG.get("auxiliary", {})
        assert "skill_retrieval" in aux, (
            "auxiliary.skill_retrieval config block is missing — "
            "retrieval falls back to the main model with no override path"
        )
        block = aux["skill_retrieval"]
        assert isinstance(block, dict)
        # Must have the same shape as other aux task blocks
        for key in ("provider", "model", "base_url", "api_key", "timeout"):
            assert key in block, f"skill_retrieval config missing key: {key}"

    def test_skill_retrieval_resolves_independently(self):
        """_resolve_task_provider_model must read skill_retrieval config,
        not just fall through to 'auto'."""
        from agent.auxiliary_client import _resolve_task_provider_model

        with patch(
            "agent.auxiliary_client._get_auxiliary_task_config",
            return_value={
                "provider": "openrouter",
                "model": "google/gemini-3-flash-preview",
                "base_url": "",
                "api_key": "",
            },
        ):
            provider, model, base_url, api_key, api_mode = (
                _resolve_task_provider_model("skill_retrieval")
            )
        assert provider == "openrouter"
        assert model == "google/gemini-3-flash-preview"

    def test_skill_retrieval_timeout_from_config(self):
        """call_llm must read timeout from auxiliary.skill_retrieval.timeout
        when the caller does not pass an explicit timeout."""
        from agent.auxiliary_client import _get_task_timeout

        with patch(
            "agent.auxiliary_client._get_auxiliary_task_config",
            return_value={"timeout": 42},
        ):
            assert _get_task_timeout("skill_retrieval") == 42
