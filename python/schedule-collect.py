"""Bounded, read-only inputs for the scheduler's file and sandbox log programs."""
import json
import pathlib
import subprocess
import sys

request = json.load(sys.stdin)
limit = 48 * 1024
if request["ssh"]:
    user, host = request["ssh"]
    result = subprocess.run(
        ["ssh", "-F", "/workspace/.ssh/config", "-o", "BatchMode=yes",
         "-o", "ConnectTimeout=10", *(["-o", "User=" + user] if user else []), host,
         "tail", "-c", str(limit), "--", request["path"]],
        check=True, stdout=subprocess.PIPE, timeout=15,
    )
    content = result.stdout
else:
    root = pathlib.Path.cwd().resolve()
    path = pathlib.Path(request["path"]).resolve(strict=True)
    if (not path.is_relative_to(root) or not path.is_file()
            or any(part.startswith(".") for part in path.relative_to(root).parts)):
        raise ValueError("Not a regular workspace file")
    with path.open("rb") as stream:
        content = stream.read(limit + 1)
if len(content) > limit:
    raise ValueError("File exceeds collector limit")
sys.stdout.buffer.write(content)
