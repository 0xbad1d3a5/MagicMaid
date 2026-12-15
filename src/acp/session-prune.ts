import { once } from "node:events";
import { createReadStream, createWriteStream, existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

export const DEFAULT_PRUNE_THRESHOLD_BYTES = 200 * 1024 * 1024; // 200 MB
export const DEFAULT_PRUNE_SAFETY_BUFFER_LINES = 100;
export const DEFAULT_PRUNE_MIN_SAVINGS_BYTES = 1 * 1024 * 1024; // 1 MB
const MIN_INLINE_IMAGE_BASE64_CHARS = 256;

const SHA256_ASSET_ID_RE = /sha256:[0-9a-f]{64}/g;
const PARENT_ID_FIELD_RE = /"parentId"\s*:\s*"([^"]+)"/;

export interface SessionPruneOptions {
  sessionStateDir?: string;
  env?: NodeJS.ProcessEnv;
  thresholdBytes?: number;
  safetyBufferLines?: number;
  minSavingsBytes?: number;
  onLog?: (message: string) => void;
}

export interface SessionPruneResult {
  pruned: boolean;
  reason?: string;
  eventsPath: string;
  originalBytes: number;
  prunedBytes: number;
  droppedBinaryAssets: number;
  strippedToolImageContents: number;
  relinkedParents: number;
  durationMs: number;
}

export function resolveCopilotSessionStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const copilotHome = env.COPILOT_HOME?.trim();
  if (copilotHome) {
    return path.join(copilotHome, "session-state");
  }
  return path.join(os.homedir(), ".copilot", "session-state");
}

function resolveSurvivingParent(
  parentId: unknown,
  remappedParentIds: Map<string, string | null>,
): string | null {
  if (typeof parentId !== "string" || parentId.length === 0) {
    return null;
  }
  let current: string | null = parentId;
  const visited = new Set<string>();
  while (current !== null && remappedParentIds.has(current)) {
    if (visited.has(current)) {
      return null;
    }
    visited.add(current);
    current = remappedParentIds.get(current) ?? null;
  }
  return current;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function writeLineWithBackpressure(
  stream: ReturnType<typeof createWriteStream>,
  line: string,
): Promise<void> {
  if (!stream.write(`${line}\n`)) {
    await once(stream, "drain");
  }
}

/**
 * Safely prunes pre-compaction inline image payloads from a Copilot CLI session's
 * `events.jsonl` before `session/load` when the file grows past `thresholdBytes`.
 *
 * Only modifies events strictly before `(lastAppliedCompactionLine - safetyBufferLines)`:
 * - Drops unreferenced `session.binary_asset` lines (re-stitching `parentId` links).
 * - Strips inline base64 image entries from `tool.execution_complete.data.result.contents`
 *   while preserving text `content`, `structuredContent`, and `binaryResultsForLlm`.
 *
 * Never touches active post-compaction turns or any `assetId` still referenced in the tail.
 */
export async function pruneSessionEventsIfNeeded(
  sessionId: string,
  options: SessionPruneOptions = {},
): Promise<SessionPruneResult> {
  const startedAt = Date.now();
  const sessionStateDir =
    options.sessionStateDir ?? resolveCopilotSessionStateDir(options.env);
  const eventsPath = path.join(sessionStateDir, sessionId, "events.jsonl");
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_PRUNE_THRESHOLD_BYTES;
  const safetyBufferLines = Math.max(
    0,
    options.safetyBufferLines ?? DEFAULT_PRUNE_SAFETY_BUFFER_LINES,
  );
  const minSavingsBytes = options.minSavingsBytes ?? DEFAULT_PRUNE_MIN_SAVINGS_BYTES;

  const skipped = (reason: string, originalBytes = 0): SessionPruneResult => ({
    pruned: false,
    reason,
    eventsPath,
    originalBytes,
    prunedBytes: originalBytes,
    droppedBinaryAssets: 0,
    strippedToolImageContents: 0,
    relinkedParents: 0,
    durationMs: Date.now() - startedAt,
  });

  if (!existsSync(eventsPath)) {
    return skipped("events.jsonl not found");
  }

  let originalBytes: number;
  try {
    originalBytes = statSync(eventsPath).size;
  } catch (err) {
    return skipped(
      `stat failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (originalBytes < thresholdBytes) {
    return skipped("below threshold", originalBytes);
  }

  // Pass 1: locate the latest applied session.compaction_complete line.
  let lastCompactionLine = 0;
  let totalLines = 0;
  {
    const rl = readline.createInterface({
      input: createReadStream(eventsPath, { encoding: "utf8", highWaterMark: 1024 * 1024 }),
      crlfDelay: Infinity,
    });
    try {
      for await (const line of rl) {
        totalLines += 1;
        if (line.length === 0) continue;
        if (line.slice(0, 256).includes('"session.compaction_complete"')) {
          try {
            const obj = JSON.parse(line) as {
              type?: string;
              data?: { success?: boolean; outcome?: string };
            };
            if (
              obj.type === "session.compaction_complete" &&
              obj.data?.success === true &&
              obj.data?.outcome === "applied"
            ) {
              lastCompactionLine = totalLines;
            }
          } catch {
            // Ignore malformed line
          }
        }
      }
    } finally {
      rl.close();
    }
  }

  if (lastCompactionLine <= 1) {
    return skipped("no applied compaction yet", originalBytes);
  }

  const cutoffLine = Math.max(1, lastCompactionLine - safetyBufferLines);
  if (cutoffLine <= 1) {
    return skipped("nothing older than safety buffer", originalBytes);
  }

  // Pass 2: collect all sha256 asset IDs referenced at or after cutoffLine so they are never dropped.
  const referencedAssetIds = new Set<string>();
  {
    const rl = readline.createInterface({
      input: createReadStream(eventsPath, { encoding: "utf8", highWaterMark: 1024 * 1024 }),
      crlfDelay: Infinity,
    });
    let lineNo = 0;
    try {
      for await (const line of rl) {
        lineNo += 1;
        if (lineNo < cutoffLine || line.length === 0) continue;
        SHA256_ASSET_ID_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = SHA256_ASSET_ID_RE.exec(line)) !== null) {
          referencedAssetIds.add(match[0]);
        }
      }
    } finally {
      rl.close();
    }
  }

  // Pass 3: stream-rewrite events.jsonl to a sibling temp file.
  const tmpPath = `${eventsPath}.${process.pid}.${Date.now()}.prune.tmp`;
  const remappedParentIds = new Map<string, string | null>();
  let droppedBinaryAssets = 0;
  let strippedToolImageContents = 0;
  let relinkedParents = 0;
  let writtenLines = 0;
  let sawSessionStart = false;

  const ws = createWriteStream(tmpPath, { encoding: "utf8", highWaterMark: 1024 * 1024 });
  const wsErrorPromise = new Promise<never>((_, reject) => {
    ws.once("error", reject);
  });

  const cleanupTmp = () => {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failures
    }
  };

  try {
    const rl = readline.createInterface({
      input: createReadStream(eventsPath, { encoding: "utf8", highWaterMark: 1024 * 1024 }),
      crlfDelay: Infinity,
    });
    let lineNo = 0;

    try {
      for await (const line of rl) {
        lineNo += 1;
        if (line.length === 0) continue;

        const head = line.slice(0, 256);
        if (lineNo === 1 && head.includes('"session.start"')) {
          sawSessionStart = true;
        }

        const isPreCutoff = lineNo < cutoffLine;
        const mightBeBinaryAsset = isPreCutoff && head.includes('"session.binary_asset"');
        const mightBeToolCompleteWithContents =
          isPreCutoff &&
          head.includes('"tool.execution_complete"') &&
          line.includes('"contents"');

        let needsParentRelink = false;
        if (remappedParentIds.size > 0 && !mightBeBinaryAsset && !mightBeToolCompleteWithContents) {
          const tailSlice = line.length > 512 ? line.slice(-512) : line;
          const m = PARENT_ID_FIELD_RE.exec(tailSlice) ?? PARENT_ID_FIELD_RE.exec(line);
          if (m && remappedParentIds.has(m[1])) {
            needsParentRelink = true;
          }
        }

        if (!mightBeBinaryAsset && !mightBeToolCompleteWithContents && !needsParentRelink) {
          await Promise.race([writeLineWithBackpressure(ws, line), wsErrorPromise]);
          writtenLines += 1;
          continue;
        }

        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          // Preserve unparseable lines verbatim
          await Promise.race([writeLineWithBackpressure(ws, line), wsErrorPromise]);
          writtenLines += 1;
          continue;
        }

        // Case A: Pre-cutoff session.binary_asset not referenced in active tail -> drop & remap parentId
        if (mightBeBinaryAsset && obj.type === "session.binary_asset") {
          const data = obj.data as Record<string, unknown> | undefined;
          const assetId = typeof data?.assetId === "string" ? data.assetId : null;
          if (!assetId || !referencedAssetIds.has(assetId)) {
            const survivingParent = resolveSurvivingParent(obj.parentId, remappedParentIds);
            if (typeof obj.id === "string" && obj.id.length > 0) {
              remappedParentIds.set(obj.id, survivingParent);
            }
            droppedBinaryAssets += 1;
            continue;
          }
        }

        let modified = false;

        // Relink parentId if its direct parent was dropped
        if (
          typeof obj.parentId === "string" &&
          remappedParentIds.has(obj.parentId)
        ) {
          obj.parentId = resolveSurvivingParent(obj.parentId, remappedParentIds);
          relinkedParents += 1;
          modified = true;
        }

        // Case B: Pre-cutoff tool.execution_complete with inline base64 images in data.result.contents
        if (mightBeToolCompleteWithContents && obj.type === "tool.execution_complete") {
          const data = obj.data as Record<string, unknown> | undefined;
          const result = data?.result as Record<string, unknown> | undefined;
          if (result && Array.isArray(result.contents)) {
            const keptContents: unknown[] = [];
            let removedHere = 0;
            for (const entry of result.contents) {
              const item = entry as Record<string, unknown> | null;
              if (
                item &&
                typeof item === "object" &&
                item.type === "image" &&
                typeof item.data === "string" &&
                item.data.length >= MIN_INLINE_IMAGE_BASE64_CHARS
              ) {
                removedHere += 1;
              } else {
                keptContents.push(entry);
              }
            }
            if (removedHere > 0) {
              if (keptContents.length === 0) {
                delete result.contents;
              } else {
                result.contents = keptContents;
              }
              strippedToolImageContents += removedHere;
              modified = true;
            }
          }
        }

        const outLine = modified ? JSON.stringify(obj) : line;
        await Promise.race([writeLineWithBackpressure(ws, outLine), wsErrorPromise]);
        writtenLines += 1;
      }
    } finally {
      rl.close();
    }

    await new Promise<void>((resolve, reject) => {
      ws.once("finish", resolve);
      ws.once("error", reject);
      ws.end();
    });

    const prunedBytes = statSync(tmpPath).size;
    const savedBytes = originalBytes - prunedBytes;

    if (!sawSessionStart || writtenLines === 0) {
      cleanupTmp();
      return skipped("sanity check failed (missing session.start)", originalBytes);
    }

    if (
      savedBytes < minSavingsBytes ||
      (droppedBinaryAssets === 0 && strippedToolImageContents === 0)
    ) {
      cleanupTmp();
      return skipped("savings below threshold", originalBytes);
    }

    renameSync(tmpPath, eventsPath);
    const durationMs = Date.now() - startedAt;
    options.onLog?.(
      `Pruned session ${sessionId} events.jsonl: ${formatMiB(originalBytes)} -> ${formatMiB(prunedBytes)} ` +
        `(dropped ${droppedBinaryAssets} binary_asset, stripped ${strippedToolImageContents} tool image contents, ` +
        `relinked ${relinkedParents} parents in ${(durationMs / 1000).toFixed(1)}s)`,
    );
    return {
      pruned: true,
      eventsPath,
      originalBytes,
      prunedBytes,
      droppedBinaryAssets,
      strippedToolImageContents,
      relinkedParents,
      durationMs,
    };
  } catch (err) {
    cleanupTmp();
    const message = err instanceof Error ? err.message : String(err);
    options.onLog?.(`Failed to prune session ${sessionId} events.jsonl: ${message}`);
    return skipped(`prune error: ${message}`, originalBytes);
  }
}
