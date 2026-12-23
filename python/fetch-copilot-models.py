"""
Lists every model GitHub Copilot's API offers this account (chat, image, embeddings, ...),
flagging which ones appear in the model picker, using the signed-in Copilot CLI credential
(never outputs or logs any token). Listing models does not run a model, so it consumes no
Copilot credits.
"""
import importlib.util
import json
import pathlib
import urllib.request

_spec = importlib.util.spec_from_file_location(
    "fetch_copilot_quota", pathlib.Path(__file__).with_name("fetch-copilot-quota.py")
)
_quota = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_quota)


def _get(url: str, token: str) -> dict:
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
            "User-Agent": "MagicMaid",
            "Copilot-Integration-Id": "copilot-developer-cli",
        },
    )
    with urllib.request.urlopen(req, timeout=6) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    tokens = _quota._find_copilot_cli_tokens()
    if not tokens:
        print(json.dumps({"ok": False, "error": "no_credential"}))
        return 0

    last_err = "request_failed"
    for tok in tokens:
        try:
            api = (_get("https://api.github.com/copilot_internal/user", tok).get("endpoints") or {}).get("api")
            if not api:
                last_err = "no_api_endpoint"
                continue
            listed = _get(api.rstrip("/") + "/models", tok).get("data") or []
        except Exception as exc:
            last_err = type(exc).__name__
            continue

        models = [
            {
                "id": m["id"],
                "type": (m.get("capabilities") or {}).get("type") or "other",
                "picker": m.get("model_picker_enabled") is True,
                "category": m.get("model_picker_category") or "",
                "efforts": ((m.get("capabilities") or {}).get("supports") or {}).get("reasoning_effort") or [],
            }
            for m in listed
            if isinstance(m, dict)
            and isinstance(m.get("id"), str)
            and (m.get("policy") or {}).get("state") != "disabled"
        ]
        print(json.dumps({"ok": True, "models": models}))
        return 0

    print(json.dumps({"ok": False, "error": last_err}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
