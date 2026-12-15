"""
Fetches non-secret GitHub Copilot account quota metadata from
https://api.github.com/copilot_internal/user using the signed-in Copilot CLI
credential from Windows Credential Manager (never outputs or logs any token).
"""
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import urllib.request


class CREDENTIALW(ctypes.Structure):
    _fields_ = [
        ("Flags", wt.DWORD),
        ("Type", wt.DWORD),
        ("TargetName", wt.LPWSTR),
        ("Comment", wt.LPWSTR),
        ("LastWritten", wt.FILETIME),
        ("CredentialBlobSize", wt.DWORD),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_byte)),
        ("Persist", wt.DWORD),
        ("AttributeCount", wt.DWORD),
        ("Attributes", ctypes.c_void_p),
        ("TargetAlias", wt.LPWSTR),
        ("UserName", wt.LPWSTR),
    ]


def _decode_cred_blob(raw: bytes) -> str | None:
    for enc in ("utf-8", "utf-16-le"):
        try:
            s = raw.decode(enc).strip("\x00\r\n ")
            if s and all(32 <= ord(c) < 127 for c in s):
                return s
        except Exception:
            pass
    return None


def _find_copilot_cli_tokens() -> list[str]:
    tokens: list[str] = []
    for env_key in ("COPILOT_GITHUB_TOKEN", "GH_TOKEN"):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            tokens.append(val)

    if sys.platform != "win32":
        return tokens

    advapi32 = ctypes.WinDLL("advapi32.dll")
    advapi32.CredEnumerateW.argtypes = [
        wt.LPWSTR,
        wt.DWORD,
        ctypes.POINTER(wt.DWORD),
        ctypes.POINTER(ctypes.POINTER(ctypes.POINTER(CREDENTIALW))),
    ]
    advapi32.CredEnumerateW.restype = wt.BOOL
    advapi32.CredFree.argtypes = [ctypes.c_void_p]

    count = wt.DWORD(0)
    creds = ctypes.POINTER(ctypes.POINTER(CREDENTIALW))()
    if not advapi32.CredEnumerateW(None, 0, ctypes.byref(count), ctypes.byref(creds)):
        return tokens

    try:
        preferred: list[str] = []
        fallback: list[str] = []
        for i in range(count.value):
            c = creds[i].contents
            target = c.TargetName or ""
            if "copilot-cli" not in target.lower():
                continue
            sz = c.CredentialBlobSize
            if sz <= 0 or not c.CredentialBlob:
                continue
            raw = bytes((c.CredentialBlob[j] & 0xFF) for j in range(sz))
            tok = _decode_cred_blob(raw)
            if not tok:
                continue
            if ":github.copilot-cli" in target:
                preferred.append(tok)
            else:
                fallback.append(tok)
        tokens.extend(preferred)
        tokens.extend(fallback)
    finally:
        advapi32.CredFree(creds)

    return tokens


def main() -> int:
    tokens = _find_copilot_cli_tokens()
    if not tokens:
        print(json.dumps({"ok": False, "error": "no_credential"}))
        return 0

    last_err = "request_failed"
    for tok in tokens:
        req = urllib.request.Request(
            "https://api.github.com/copilot_internal/user",
            headers={
                "Authorization": f"Bearer {tok}",
                "Accept": "application/json",
                "User-Agent": "MagicMaid",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            last_err = type(exc).__name__
            continue

        snapshots = data.get("quota_snapshots") or {}
        prem = snapshots.get("premium_interactions") or {}
        out = {
            "ok": True,
            "plan": data.get("copilot_plan") or "copilot",
            "sku": data.get("access_type_sku") or None,
            "reset_date": data.get("quota_reset_date") or None,
            "reset_date_utc": data.get("quota_reset_date_utc") or None,
            "token_based_billing": bool(prem.get("token_based_billing")),
            "unlimited": bool(prem.get("unlimited")),
            "entitlement": float(prem.get("entitlement") or 0),
            "credits_used": float(prem.get("credits_used") or 0),
            "remaining": float(prem.get("quota_remaining") if prem.get("quota_remaining") is not None else (prem.get("remaining") or 0)),
            "percent_remaining": float(prem.get("percent_remaining") if prem.get("percent_remaining") is not None else 100.0),
            "overage_count": float(prem.get("overage_count") or 0),
            "overage_permitted": bool(prem.get("overage_permitted")),
        }
        print(json.dumps(out))
        return 0

    print(json.dumps({"ok": False, "error": last_err}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
