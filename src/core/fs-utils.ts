import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Writes a file atomically via a temp sibling file + rename, falling back cleanly
 * on Windows transient locks and removing any leftover temp file.
 */
export function atomicWriteFileSync(targetPath: string, content: string | Buffer): void {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content);
  try {
    renameSync(tmpPath, targetPath);
  } catch {
    writeFileSync(targetPath, content);
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp cleanup errors
    }
  }
}
