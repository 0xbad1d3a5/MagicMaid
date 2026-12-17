#!/usr/bin/env python3
"""
Fetch or verify the pinned third-party binaries listed in vendor.lock.json.

Files land in gitignored .data/vendor/. Each download and each extracted file is
checked against its pinned SHA-256, so a compromised mirror can't swap the bytes.

Usage:
  python python/fetch-vendor.py          # download anything missing or mismatched
  python python/fetch-vendor.py --check  # verify only; exit 1 if anything is wrong
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = REPO_ROOT / "vendor.lock.json"
VENDOR_DIR = REPO_ROOT / ".data" / "vendor"
USER_AGENT = "MagicMaid-fetch-vendor/1.0"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str | None:
    if not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def applies(package: dict) -> bool:
    platforms = package.get("platforms")
    return not platforms or sys.platform in platforms


def package_status(package: dict) -> dict[str, str]:
    status = {}
    for rel, spec in package["files"].items():
        actual = sha256_file(VENDOR_DIR / rel)
        status[rel] = "ok" if actual == spec["sha256"].lower() else ("missing" if actual is None else "mismatch")
    return status


def download(package: dict) -> bytes:
    errors = []
    for url in package["urls"]:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = resp.read()
        except Exception as exc:  # try the next mirror
            errors.append(f"{url}: {exc}")
            continue
        digest = sha256_bytes(data)
        if digest == package["sha256"].lower():
            return data
        errors.append(f"{url}: sha256 {digest} does not match pinned {package['sha256']}")
    raise RuntimeError(f"{package['name']}: no mirror returned the pinned file\n  " + "\n  ".join(errors))


def decompress_zstd(data: bytes) -> bytes:
    try:
        from compression import zstd  # Python 3.14+
    except ImportError:
        try:
            import zstandard  # type: ignore[import-not-found]
        except ImportError as exc:
            raise RuntimeError("Extracting .tar.zst needs Python 3.14+ or the 'zstandard' package") from exc
        return zstandard.ZstdDecompressor().decompress(data, max_output_size=512 * 1024 * 1024)
    return zstd.decompress(data)


def extract(package: dict, data: bytes) -> dict[str, bytes]:
    archive = package.get("archive")
    if not archive:
        (rel,) = package["files"].keys()
        return {rel: data}
    if archive != "tar.zst":
        raise RuntimeError(f"{package['name']}: unsupported archive type {archive}")
    out: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(decompress_zstd(data))) as tar:
        for rel, spec in package["files"].items():
            member = tar.extractfile(spec["member"])
            if member is None:
                raise RuntimeError(f"{package['name']}: {spec['member']} missing from archive")
            out[rel] = member.read()
    return out


def install(package: dict) -> None:
    contents = extract(package, download(package))
    for rel, data in contents.items():
        expected = package["files"][rel]["sha256"].lower()
        if sha256_bytes(data) != expected:
            raise RuntimeError(f"{package['name']}: extracted {rel} does not match pinned sha256")
        target = VENDOR_DIR / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=target.name + ".")
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp, target)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="verify only; don't download")
    args = parser.parse_args()

    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    failed = False
    for package in manifest["packages"]:
        if not applies(package):
            continue
        label = f"{package['name']} {package['version']}"
        status = package_status(package)
        if all(s == "ok" for s in status.values()):
            print(f"ok       {label}")
            continue
        if args.check:
            failed = True
            print(f"BAD      {label}: " + ", ".join(f"{k}={v}" for k, v in status.items() if v != "ok"))
            continue
        try:
            install(package)
            print(f"fetched  {label}")
        except Exception as exc:
            failed = True
            print(f"FAILED   {label}: {exc}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
