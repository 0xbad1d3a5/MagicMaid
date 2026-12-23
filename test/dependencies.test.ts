import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { checkDependencies } from "../dist/service/dependencies.js";
import { getProjectRoot } from "../dist/core/paths.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("dependencies", () => {
  it("verifies pinned vendor files by hash and skips other platforms", () => {
    const root = mkdtempSync(path.join(tmpdir(), "mm-deps-"));
    try {
      writeFileSync(path.join(root, "vendor.lock.json"), JSON.stringify({
        packages: [
          { name: "good", version: "1", files: { "a/good.bin": { sha256: sha("good") } } },
          { name: "tampered", version: "1", files: { "a/bad.bin": { sha256: sha("expected") } } },
          { name: "absent", version: "1", files: { "a/none.bin": { sha256: sha("x") } } },
          { name: "linux-only", version: "1", platforms: ["linux"], files: { "a/l.so": { sha256: sha("x") } } },
        ],
      }));
      mkdirSync(path.join(root, ".data", "vendor", "a"), { recursive: true });
      mkdirSync(path.join(root, ".data", ".venv", "Scripts"), { recursive: true });
      writeFileSync(path.join(root, ".data", ".venv", "Scripts", "python.exe"), "");
      writeFileSync(path.join(root, ".data", "vendor", "a", "good.bin"), "good");
      writeFileSync(path.join(root, ".data", "vendor", "a", "bad.bin"), "swapped");

      const status = checkDependencies(root, "win32");
      assert.deepEqual(status.vendor, { good: "ok", tampered: "mismatch", absent: "missing" });
      assert.equal(status.python_venv, true);
      assert.equal(status.ok, false);
      assert.equal(status.fix, "npm run setup");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps native binaries and oversized files out of git", (t) => {
    const root = getProjectRoot();
    let tracked: string[];
    try {
      tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    } catch {
      t.skip("not a git checkout");
      return;
    }
    const nativeBinaries = tracked.filter((f) => /\.(dll|exe|so|dylib|pyd|zst|zip|7z|tar|gz)$/i.test(f));
    assert.deepEqual(nativeBinaries, [], "pin third-party binaries in vendor.lock.json instead of committing them");
    const oversized = tracked.filter((f) => {
      try {
        return statSync(path.join(root, f)).size > 10 * 1024 * 1024;
      } catch {
        return false;
      }
    });
    assert.deepEqual(oversized, [], "files over 10 MiB don't belong in git");
  });
});
