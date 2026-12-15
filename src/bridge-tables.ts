import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type TableAlignment = "left" | "center" | "right";

export interface ParsedMarkdownTable {
  headers: string[];
  alignments: TableAlignment[];
  rows: string[][];
}

export interface RenderedTableFile {
  filename: string;
  data: Uint8Array;
  contentType: string;
}

export type TablePngRenderer = (tables: ParsedMarkdownTable[]) => Promise<Uint8Array[]>;

export interface FormatDiscordTablesOptions {
  /** Maximum monospace columns that fit cleanly on a cellphone Discord screen (default: 38). */
  maxMobileWidth?: number;
  /** Optional custom batch PNG renderer (defaults to scripts/render-table.py via Python + Pillow). */
  renderPng?: TablePngRenderer;
  onLog?: (message: string) => void;
}

export interface FormatDiscordTablesResult {
  text: string;
  files: RenderedTableFile[];
  compactTableCount: number;
  pngTableCount: number;
}

export const DEFAULT_MAX_MOBILE_TABLE_WIDTH = 38;
const RENDER_TABLE_TIMEOUT_MS = 15_000;

/**
 * Computes monospace visual column width (CJK / Fullwidth / Emoji = 2, combining = 0, ASCII = 1).
 */
export function getMonospaceWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    // Combining marks & zero-width joiners / variation selectors
    if (
      (cp >= 0x0300 && cp <= 0x036f) ||
      (cp >= 0x1ab0 && cp <= 0x1aff) ||
      (cp >= 0x1dc0 && cp <= 0x1dff) ||
      (cp >= 0x20d0 && cp <= 0x20ff) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xfe20 && cp <= 0xfe2f) ||
      cp === 0x200d
    ) {
      continue;
    }
    // East Asian Wide / Fullwidth + common emoji ranges
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2329 && cp <= 0x232a) ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3040 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/**
 * Strips inline Markdown syntax so cells measure and render cleanly in monospace or PNG.
 */
export function stripInlineMarkdown(cell: string): string {
  return cell
    .replace(/\\\|/g, "|")
    .replace(/<br\s*\/?>/gi, " / ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[^\w*])\*([^*]+)\*(?!\*)/g, "$1$2")
    .replace(/(^|[^\w_])_([^_]+)_(?!_)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

function splitTableRow(line: string): string[] | null {
  if (!line.includes("|")) {
    return null;
  }
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }

  const cells: string[] = [];
  let cur = "";
  let inCode = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      cur += "\\|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());

  // Strip optional leading/trailing empty cells from outer pipes: | a | b |
  if (trimmed.startsWith("|") && cells.length > 0 && cells[0] === "") {
    cells.shift();
  }
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|") && cells.length > 0 && cells[cells.length - 1] === "") {
    cells.pop();
  }

  return cells.length >= 2 ? cells : null;
}

function parseSeparatorRow(line: string, expectedCols: number): TableAlignment[] | null {
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) {
    return null;
  }
  const alignments: TableAlignment[] = [];
  for (const c of cells) {
    if (!/^:?-{2,}:?$/.test(c)) {
      return null;
    }
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function padCell(text: string, targetWidth: number, align: TableAlignment): string {
  const w = getMonospaceWidth(text);
  const diff = Math.max(0, targetWidth - w);
  if (align === "right") {
    return `${" ".repeat(diff)}${text}`;
  }
  if (align === "center") {
    const left = Math.floor(diff / 2);
    const right = diff - left;
    return `${" ".repeat(left)}${text}${" ".repeat(right)}`;
  }
  return `${text}${" ".repeat(diff)}`;
}

export function measureCompactTableWidth(table: ParsedMarkdownTable): {
  colWidths: number[];
  totalWidth: number;
} {
  const ncols = table.headers.length;
  const colWidths = new Array<number>(ncols).fill(1);
  for (let c = 0; c < ncols; c++) {
    colWidths[c] = Math.max(colWidths[c], getMonospaceWidth(table.headers[c] ?? ""));
  }
  for (const row of table.rows) {
    for (let c = 0; c < ncols; c++) {
      colWidths[c] = Math.max(colWidths[c], getMonospaceWidth(row[c] ?? ""));
    }
  }
  // Box width: │ + (1 space + content + 1 space + │) * ncols = 1 + sum(w + 3)
  const totalWidth = 1 + colWidths.reduce((sum, w) => sum + w + 3, 0);
  return { colWidths, totalWidth };
}

export function renderCompactBoxTable(table: ParsedMarkdownTable): string {
  const { colWidths } = measureCompactTableWidth(table);
  const top = `┌${colWidths.map((w) => "─".repeat(w + 2)).join("┬")}┐`;
  const mid = `├${colWidths.map((w) => "─".repeat(w + 2)).join("┼")}┤`;
  const bot = `└${colWidths.map((w) => "─".repeat(w + 2)).join("┴")}┘`;

  const fmtRow = (cells: string[]): string =>
    `│${colWidths
      .map((w, i) => ` ${padCell(cells[i] ?? "", w, table.alignments[i] ?? "left")} `)
      .join("│")}│`;

  const lines = [top, fmtRow(table.headers), mid, ...table.rows.map(fmtRow), bot];
  return `\`\`\`\n${lines.join("\n")}\n\`\`\``;
}

export function renderFallbackBulletCards(table: ParsedMarkdownTable): string {
  const lines: string[] = [];
  for (const row of table.rows) {
    const title = row[0]?.trim() || "(row)";
    const rest: string[] = [];
    for (let c = 1; c < table.headers.length; c++) {
      const val = (row[c] ?? "").trim();
      if (!val) continue;
      const hdr = (table.headers[c] ?? "").trim();
      rest.push(hdr ? `${hdr}: ${val}` : val);
    }
    lines.push(rest.length > 0 ? `• **${title}** — ${rest.join(" · ")}` : `• **${title}**`);
  }
  return lines.join("\n");
}

function resolveProjectRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..");
}

function resolvePythonExecutable(projectRoot: string): string {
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

export async function renderTablesToPngs(
  tables: ParsedMarkdownTable[],
): Promise<Uint8Array[]> {
  if (tables.length === 0) {
    return [];
  }
  const projectRoot = resolveProjectRoot();
  const scriptPath = path.join(projectRoot, "scripts", "render-table.py");
  if (!existsSync(scriptPath)) {
    throw new Error(`Table renderer script not found: ${scriptPath}`);
  }
  const pythonExe = resolvePythonExecutable(projectRoot);

  return new Promise<Uint8Array[]>((resolve, reject) => {
    const child = spawn(pythonExe, [scriptPath], {
      cwd: projectRoot,
      env: { ...process.env, PYTHONUTF8: "1" },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore
        }
        reject(new Error(`Table PNG renderer timed out after ${RENDER_TABLE_TIMEOUT_MS}ms`));
      }
    }, RENDER_TABLE_TIMEOUT_MS);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(`render-table.py exited with code ${code}: ${stderr.slice(0, 300)}`));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdoutChunks).toString("utf8")) as {
          pngs?: unknown;
        };
        if (!Array.isArray(parsed.pngs) || parsed.pngs.length !== tables.length) {
          reject(new Error("render-table.py returned unexpected PNG count"));
          return;
        }
        const buffers = parsed.pngs.map((b64) => new Uint8Array(Buffer.from(String(b64), "base64")));
        resolve(buffers);
      } catch (err) {
        reject(err);
      }
    });

    child.stdin.write(JSON.stringify({ tables }), "utf8");
    child.stdin.end();
  });
}

interface TextSegment {
  kind: "text";
  content: string;
}

interface TableSegment {
  kind: "table";
  raw: string;
  table: ParsedMarkdownTable;
}

type Segment = TextSegment | TableSegment;

function parseSegments(markdown: string): Segment[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const segments: Segment[] = [];
  let textBuf: string[] = [];
  let inFence = false;
  let fenceChar = "";

  const flushText = () => {
    if (textBuf.length > 0) {
      segments.push({ kind: "text", content: textBuf.join("\n") });
      textBuf = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      textBuf.push(line);
      i += 1;
      continue;
    }

    if (!inFence && i + 2 < lines.length) {
      const headerCells = splitTableRow(line);
      if (headerCells) {
        const alignments = parseSeparatorRow(lines[i + 1], headerCells.length);
        if (alignments) {
          const bodyRows: string[][] = [];
          const rawLines = [line, lines[i + 1]];
          let j = i + 2;
          while (j < lines.length) {
            const rowLine = lines[j];
            if (!rowLine.trim() || /^\s*(`{3,}|~{3,})/.test(rowLine)) {
              break;
            }
            const rowCells = splitTableRow(rowLine);
            if (!rowCells) {
              break;
            }
            const normalized = rowCells.slice(0, headerCells.length).map(stripInlineMarkdown);
            while (normalized.length < headerCells.length) {
              normalized.push("");
            }
            bodyRows.push(normalized);
            rawLines.push(rowLine);
            j += 1;
          }

          if (bodyRows.length > 0) {
            flushText();
            segments.push({
              kind: "table",
              raw: rawLines.join("\n"),
              table: {
                headers: headerCells.map(stripInlineMarkdown),
                alignments,
                rows: bodyRows,
              },
            });
            i = j;
            continue;
          }
        }
      }
    }

    textBuf.push(line);
    i += 1;
  }

  flushText();
  return segments;
}

/**
 * Scans an assistant reply for Markdown pipe tables (outside fenced code blocks):
 * - Tables fitting within `maxMobileWidth` (default 38 monospace cols) render inline as compact Unicode box tables.
 * - Wider tables render as crisp dark-mode PNG attachments (falling back to bullet cards if PNG rendering fails).
 */
export async function formatDiscordTables(
  markdown: string,
  options: FormatDiscordTablesOptions = {},
): Promise<FormatDiscordTablesResult> {
  if (!markdown.includes("|")) {
    return { text: markdown, files: [], compactTableCount: 0, pngTableCount: 0 };
  }

  const maxMobileWidth = options.maxMobileWidth ?? DEFAULT_MAX_MOBILE_TABLE_WIDTH;
  const segments = parseSegments(markdown);
  const tableSegments = segments.filter((s): s is TableSegment => s.kind === "table");
  if (tableSegments.length === 0) {
    return { text: markdown, files: [], compactTableCount: 0, pngTableCount: 0 };
  }

  const wideIndices: number[] = [];
  const wideTables: ParsedMarkdownTable[] = [];

  segments.forEach((seg, idx) => {
    if (seg.kind !== "table") return;
    const { totalWidth } = measureCompactTableWidth(seg.table);
    if (totalWidth > maxMobileWidth) {
      wideIndices.push(idx);
      wideTables.push(seg.table);
    }
  });

  let pngBuffers: Uint8Array[] | null = null;
  if (wideTables.length > 0) {
    const renderer = options.renderPng ?? renderTablesToPngs;
    try {
      pngBuffers = await renderer(wideTables);
    } catch (err) {
      options.onLog?.(
        `Table PNG render failed; falling back to bullet cards: ${err instanceof Error ? err.message : String(err)}`,
      );
      pngBuffers = null;
    }
  }

  const files: RenderedTableFile[] = [];
  let compactTableCount = 0;
  let pngTableCount = 0;
  const outParts: string[] = [];

  const wideMap = new Map<number, number>();
  wideIndices.forEach((segIdx, widePos) => wideMap.set(segIdx, widePos));

  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    if (seg.kind === "text") {
      outParts.push(seg.content);
      continue;
    }

    const widePos = wideMap.get(idx);
    if (widePos === undefined) {
      compactTableCount += 1;
      outParts.push(renderCompactBoxTable(seg.table));
    } else if (pngBuffers && pngBuffers[widePos]) {
      pngTableCount += 1;
      const filename = wideTables.length === 1 ? "table.png" : `table-${pngTableCount}.png`;
      files.push({
        filename,
        data: pngBuffers[widePos],
        contentType: "image/png",
      });
      if (wideTables.length > 1) {
        outParts.push(`*(See \`${filename}\` below)*`);
      }
    } else {
      outParts.push(renderFallbackBulletCards(seg.table));
    }
  }

  const finalText = outParts
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    text: finalText,
    files,
    compactTableCount,
    pngTableCount,
  };
}
