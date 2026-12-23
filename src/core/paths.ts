import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cachedProjectRoot: string | null = null;

/**
 * Resolves the MagicMaid repository root by walking upward from this module
 * until `package.json` is found. Works identically regardless of folder depth
 * under `src/` or `dist/`.
 */
export function getProjectRoot(fromUrl: string = import.meta.url): string {
  if (cachedProjectRoot && fromUrl === import.meta.url) {
    return cachedProjectRoot;
  }
  let dir = path.dirname(fileURLToPath(fromUrl));
  for (let i = 0; i < 8; i++) {
    if (existsSync(path.join(dir, "package.json"))) {
      if (fromUrl === import.meta.url) {
        cachedProjectRoot = dir;
      }
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const fallback = path.resolve(path.dirname(fileURLToPath(fromUrl)), "..");
  if (fromUrl === import.meta.url) {
    cachedProjectRoot = fallback;
  }
  return fallback;
}

export function resolveDistEntrypoint(filename: string): string {
  return path.join(getProjectRoot(), "dist", filename);
}

export function resolveAssetsPath(...segments: string[]): string {
  return path.join(getProjectRoot(), "assets", ...segments);
}

/** Pinned third-party binaries from vendor.lock.json, fetched by `npm run setup`. */
export function resolveVendorPath(...segments: string[]): string {
  return path.join(getProjectRoot(), ".data", "vendor", ...segments);
}

export function resolvePythonHelperPath(filename: string): string {
  return path.join(getProjectRoot(), "python", filename);
}

export function resolvePythonExecutable(projectRoot: string = getProjectRoot()): string {
  const venvWin = path.join(projectRoot, ".data", ".venv", "Scripts", "python.exe");
  if (existsSync(venvWin)) {
    return venvWin;
  }
  const venvUnix = path.join(projectRoot, ".data", ".venv", "bin", "python");
  if (existsSync(venvUnix)) {
    return venvUnix;
  }
  return process.platform === "win32" ? "python" : "python3";
}
