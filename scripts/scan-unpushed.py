"""Scans commits that aren't on GitHub yet for secrets and details of this machine. Exits with 1 if it finds any.

Every added line and commit message is compared with this machine's real values (Teto's settings, user and
computer name, Discord and session IDs in .data) and with general patterns. Values are never printed.
Lines that are already public are skipped.
"""
import glob
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Settings whose values are ordinary words or model names.
HARMLESS = re.compile(r"(?i)MODEL|EFFORT|TIER|MODE|ENABLED|EMOJI|_MS$|TEXT_FILE|BANNER|PATHEXT|^OS$|PROCESSOR|DISTRO|BACKEND|DNS|ALLOW_ALL")
PATTERNS = {
    "key": r"gh[pousr]_\w{16,}|github_pat_\w{16,}|PRIVATE[ ]KEY-|ssh-(?:rsa|ed25519) AAAA|AKIA[0-9A-Z]{16}|\bsk-\w{16,}"
    r"|\b[MNO][\w-]{23,}\.[\w-]{6}\.[\w-]{27,}|discord(?:app)?\.com/api/webhooks/\d",
    "local path": r"(?i)\b[A-Z]:[\\/]+(?:Users|Dev|Hyper-V)\b|/home/(?!user\b|agent\b|sandbox\b)\w+",
    # The ranges themselves are the same everywhere, for example in firewall rules.
    "private address": r"\b(?!(?:10\.0\.0\.0/8|172\.16\.0\.0/12|192\.168\.0\.0/16|100\.64\.0\.0/10)\b)(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b",
    "email": r"[\w.+-]+@(?!users\.noreply\.github\.com|example\.)[\w-]+\.[a-z]{2,}\b",
    "long random string": r"\b(?=\w*\d)(?=\w*[a-z])(?=\w*[A-Z])[A-Za-z0-9_]{36,}\b|\b[0-9a-f]{40,}\b",
}


def git(*args: str) -> str:
    return subprocess.run(["git", "-C", ROOT, *args], capture_output=True, check=True).stdout.decode("utf-8", "replace")


def real_values() -> dict:
    values = {}

    def add(name: str, value: str) -> None:
        for part in {value.strip().strip("\"'"), *re.split(r"[,;=\s@\"']+", value)}:
            if len(part) >= 5 and not part.isalpha() or len(part) >= 6 and name in ("USERNAME", "COMPUTERNAME"):
                values.setdefault(part.lower(), name)

    settings = dict(os.environ)
    if sys.platform == "win32":
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
            for i in range(winreg.QueryInfoKey(key)[1]):
                name, value, _ = winreg.EnumValue(key, i)
                settings[name] = str(value)
    env_file = os.path.join(ROOT, ".env")
    if os.path.exists(env_file):
        with open(env_file, encoding="utf-8") as f:
            settings.update(line.split("=", 1) for line in f if "=" in line and not line.lstrip().startswith("#"))
    for name, value in settings.items():
        name = name.strip()
        if re.match(r"COPILOT_|DISCORD_|LOL_|GH_|GITHUB_|USERNAME$|COMPUTERNAME$", name) and not HARMLESS.search(name):
            add(name, value)
    for path in glob.glob(os.path.join(ROOT, ".data", "*.json")):
        with open(path, encoding="utf-8", errors="replace") as f:
            for value in re.findall(r"\b\d{17,20}\b|\b[0-9a-f]{8}-[0-9a-f-]{27}\b", f.read()):
                values.setdefault(value, f"ID from .data/{os.path.basename(path)}")
    return values


def added_lines(base: str):
    commit = where = ""
    in_message = False
    for line in git("log", "-p", "--no-color", "--no-ext-diff", "--format=%x00%h%n%an <%ae>%n%B%x01", f"{base}..HEAD").split("\n"):
        if line.startswith("\0"):
            commit, where, in_message = line[1:], "commit message", True
        elif in_message:
            yield commit, where, line.replace("\1", "")
            in_message = "\1" not in line
        elif line.startswith("+++ "):
            where = line[6:]
        elif line.startswith("+"):
            yield commit, where, line[1:]


def main() -> int:
    base = sys.argv[1] if len(sys.argv) > 1 else "origin/main"
    public = git("grep", "-hI", "", base).lower()
    values = real_values()
    lines = list(added_lines(base))
    found = set()
    for commit, where, line in lines:
        lower = line.lower()
        if lower.strip() and lower in public:
            continue
        for value, name in values.items():
            if value in lower and value not in public:
                found.add(f"{commit} {where}: value of {name}")
        for kind, pattern in PATTERNS.items():
            if re.search(pattern, line):
                found.add(f"{commit} {where}: {kind}")
    print(f"Checked {len(lines)} lines in {len({c for c, _, _ in lines})} commits against {len(values)} real values.")
    print("\n".join(sorted(found)) or "Nothing found.")
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
