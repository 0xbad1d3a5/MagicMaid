import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getProjectRoot } from "../core/paths.js";

type FileState = "ok" | "missing" | "mismatch";

interface VendorPackage {
  name: string;
  version: string;
  platforms?: string[];
  files: Record<string, { sha256: string }>;
}

export interface DependencyStatus {
  ok: boolean;
  python_venv: boolean;
  vendor: Record<string, FileState>;
  fix?: string;
}

function fileState(filePath: string, expected: string): FileState {
  if (!existsSync(filePath)) return "missing";
  const actual = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  return actual === expected.toLowerCase() ? "ok" : "mismatch";
}

/** Verifies the venv and the pinned vendor.lock.json binaries without downloading anything. */
export function checkDependencies(
  root: string = getProjectRoot(),
  platform: NodeJS.Platform = process.platform,
): DependencyStatus {
  const venvPython = platform === "win32"
    ? path.join(root, ".data", ".venv", "Scripts", "python.exe")
    : path.join(root, ".data", ".venv", "bin", "python");
  const vendor: Record<string, FileState> = {};
  let manifestOk = true;
  try {
    const manifest = JSON.parse(readFileSync(path.join(root, "vendor.lock.json"), "utf8")) as {
      packages: VendorPackage[];
    };
    for (const pkg of manifest.packages) {
      if (pkg.platforms && !pkg.platforms.includes(platform)) continue;
      const states = Object.entries(pkg.files).map(([rel, spec]) =>
        fileState(path.join(root, ".data", "vendor", rel), spec.sha256),
      );
      vendor[pkg.name] = states.find((s) => s !== "ok") ?? "ok";
    }
  } catch {
    manifestOk = false;
  }
  const python_venv = existsSync(venvPython);
  const ok = manifestOk && python_venv && Object.values(vendor).every((s) => s === "ok");
  return { ok, python_venv, vendor, ...(ok ? {} : { fix: "npm run setup" }) };
}

const CACHE_MS = 60_000;
let cached: { at: number; status: DependencyStatus } | null = null;

export function getDependencyStatus(): DependencyStatus {
  if (!cached || Date.now() - cached.at > CACHE_MS) {
    cached = { at: Date.now(), status: checkDependencies() };
  }
  return cached.status;
}
