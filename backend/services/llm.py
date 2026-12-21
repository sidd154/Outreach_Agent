from dataclasses import dataclass

import httpx

from backend.config import settings
from backend.services.resend_sender import _decrypt


@dataclass(frozen=True)
class LLMConfig:
    provider: str
    api_key: str | None
    base_url: str | None
    model: str | None
    extra_body: dict | None = None


def _normalize_ollama_base_url(url: str | None) -> str:
    """Return an OpenAI-compatible Ollama endpoint (*/v1)."""
    cleaned = (url or "").strip().rstrip("/")
    if not cleaned:
        cleaned = "http://127.0.0.1:11434"
    if not cleaned.endswith("/v1"):
        cleaned = f"{cleaned}/v1"
    return cleaned


def _decrypt_optional(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return _decrypt(value)
    except Exception:
        return None


async def validate_ollama_credentials(
    base_url: str | None, api_key: str | None, model: str | None = None
) -> tuple[bool, str, list[str]]:
    """Check an Ollama endpoint/key and confirm the model exists."""
    url = _normalize_ollama_base_url(base_url)
    is_local = "127.0.0.1" in url or "localhost" in url
    if not api_key and not is_local:
        return False, "API key is required for a remote Ollama endpoint", []
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    try:
        async with httpx.AsyncClient(timeout=25) as client:
            response = await client.get(f"{url}/models", headers=headers)
            if response.status_code in (401, 403):
                return False, "Invalid Ollama API key", []
            if response.status_code != 200:
                return (
                    False,
                    f"Ollama returned HTTP {response.status_code}",
                    [],
                )

            try:
                models = [
                    item.get("id")
                    for item in (response.json().get("data") or [])
                    if item.get("id")
                ]
            except Exception:
                models = []

            if model and models and model not in models:
                sample = ", ".join(models[:5])
                return (
                    False,
                    f"Model '{model}' not available. Available: {sample}",
                    models,
                )

            # The models endpoint is public on ollama.com, so a key is only
            # really validated by an actual completion.
            if api_key:
                probe_model = model or (models[0] if models else "")
                if not probe_model:
                    return False, "No model available on this Ollama endpoint", models
                probe = await client.post(
                    f"{url}/chat/completions",
                    headers={**headers, "Content-Type": "application/json"},
                    json={
                        "model": probe_model,
                        "messages": [{"role": "user", "content": "ping"}],
                        "max_tokens": 1,
                    },
                )
                if probe.status_code in (401, 403):
                    return False, "Invalid Ollama API key", models
                if probe.status_code >= 400:
                    detail = ""
                    try:
                        body = probe.json()
                        detail = body.get("error") or body.get("message") or ""
                    except Exception:
                        detail = ""
                    return (
                        False,
                        detail or f"Ollama chat probe failed with HTTP {probe.status_code}",
                        models,
                    )
    except Exception as e:
        return False, f"Could not reach Ollama at {url}: {e}", []

    return True, "Ollama credentials verified", models


def resolve_llm(workspace=None) -> LLMConfig:
    """Pick the configured LLM provider for a workspace.

    Workspace settings win; unset values fall back to the global env settings.
    Ollama speaks the OpenAI chat API, so the same client works for both.
    """
    raw_provider = getattr(workspace, "llm_provider", None) or settings.llm_provider
    provider = (raw_provider or "openai").strip().lower()

    if provider == "ollama":
        api_key = _decrypt_optional(getattr(workspace, "ollama_api_key_encrypted", None))
        # Local Ollama ignores the key, but the OpenAI client requires one.
        api_key = api_key or (settings.ollama_api_key or None) or "ollama"
        base_url = _normalize_ollama_base_url(
            getattr(workspace, "ollama_base_url", None) or settings.ollama_base_url
        )
        model = (
            getattr(workspace, "ollama_model", None)
            or settings.ollama_model
            or "llama3.2:latest"
        )
        effort = (settings.ollama_reasoning_effort or "").strip()
        extra_body = {"reasoning_effort": effort} if effort else None
        return LLMConfig(
            provider="ollama",
            api_key=api_key,
            base_url=base_url,
            model=model,
            extra_body=extra_body,
        )

    api_key = _decrypt_optional(getattr(workspace, "openai_api_key_encrypted", None))
    api_key = api_key or (settings.openai_api_key or None)
    model = getattr(workspace, "openai_model", None) or settings.openai_model
    return LLMConfig(provider="openai", api_key=api_key, base_url=None, model=model)
