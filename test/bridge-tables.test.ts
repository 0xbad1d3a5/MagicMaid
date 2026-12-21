import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatDiscordTables,
  getMonospaceWidth,
  measureCompactTableWidth,
  renderTablesToPngs,
  type ParsedMarkdownTable,
} from "../dist/bridge/bridge-tables.js";

describe("bridge-tables (mobile compact box vs dark-mode PNG)", () => {
  it("computes monospace display width accurately for ASCII, CJK, and emojis", () => {
    assert.equal(getMonospaceWidth("hello"), 5);
    assert.equal(getMonospaceWidth("魔法メイド"), 10);
    assert.equal(getMonospaceWidth("a魔b"), 4);
  });

  it("converts narrow cellphone-fitting Markdown tables into aligned Unicode box code blocks", async () => {
    const md = [
      "Status summary:",
      "",
      "| Part | Frames | State |",
      "| :--- | :---: | ---: |",
      "| **V1** | `9-84` | OK |",
      "| C1 | 835-912 | Done |",
      "",
      "All set!",
    ].join("\n");

    let pngCalls = 0;
    const res = await formatDiscordTables(md, {
      renderPng: async () => {
        pngCalls += 1;
        return [];
      },
    });

    assert.equal(pngCalls, 0);
    assert.equal(res.compactTableCount, 1);
    assert.equal(res.pngTableCount, 0);
    assert.equal(res.sections.length, 1);
    const { text, file } = res.sections[0];
    assert.equal(file, undefined);
    assert.match(text, /^Status summary:\n\n```\n┌/);
    assert.match(text, /│ V1\s+│  9-84   │    OK │/);
    assert.match(text, /│ C1\s+│ 835-912 │  Done │/);
    assert.match(text, /┘\n```\n\nAll set!$/);
  });

  it("renders narrow tables with non-ASCII headers or cells as PNGs after stripping Markdown", async () => {
    const md = [
      "| Key | Value |\n| --- | --- |\n| CPU | [OK](https://example.com/表演) |",
      "| Assistance | Display |\n| --- | --- |\n| Unaided | 表演 |\n| Hint | b… |\n| Answer | biǎo yǎn |",
      "| **État** | Value |\n| --- | --- |\n| CPU | OK |",
    ].join("\n\n");

    const res = await formatDiscordTables(md, {
      renderPng: async (tables) => tables.map(() => new Uint8Array([1])),
    });

    assert.match(res.sections[0].text, /│ CPU │ OK\s+│/);
    assert.doesNotMatch(res.sections[0].text, /Assistance/);
    assert.deepEqual(res.sections.map((s) => s.file?.filename), ["table-1.png", "table-2.png"]);
  });

  it("renders wide tables (>38 monospace cols) as PNG attachments while keeping compact tables inline", async () => {
    const md = [
      "Compact:",
      "| Key | Val |",
      "| --- | --- |",
      "| CPU | 4 |",
      "",
      "Wide:",
      "| Section | Japanese | English | Status |",
      "| --- | --- | --- | --- |",
      "| Verse 1 | オマジナイの衣装ひとつ抱いて | Holding close my lucky little dress | Locked |",
      "| Outro | そっと咲いて征く言葉だけ | Words that softly bloom and carry on | Locked |",
    ].join("\n");

    const captured: ParsedMarkdownTable[] = [];
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await formatDiscordTables(md, {
      renderPng: async (tables) => {
        captured.push(...tables);
        return tables.map(() => fakePng);
      },
    });

    assert.equal(res.compactTableCount, 1);
    assert.equal(res.pngTableCount, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headers[1], "Japanese");
    assert.equal(res.sections.length, 1);
    const { text, file } = res.sections[0];
    assert.equal(file?.filename, "table.png");
    assert.equal(file?.contentType, "image/png");
    assert.match(text, /┌─────┬─────┐/);
    assert.doesNotMatch(text, /\| Section \| Japanese \|/);
  });

  it("ignores Markdown pipe tables inside fenced code blocks", async () => {
    const md = [
      "Example:",
      "```markdown",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "```",
    ].join("\n");

    const res = await formatDiscordTables(md);
    assert.equal(res.compactTableCount, 0);
    assert.equal(res.pngTableCount, 0);
    assert.deepEqual(res.sections, [{ text: md }]);
  });

  it("falls back cleanly to structured bullet cards when PNG rendering fails", async () => {
    const md = [
      "| Section | Japanese | English |",
      "| --- | --- | --- |",
      "| Verse 1 | 何も無いけど寂しくなった | Nothing is wrong, yet loneliness took over |",
    ].join("\n");

    const res = await formatDiscordTables(md, {
      renderPng: async () => {
        throw new Error("Pillow unavailable");
      },
    });

    assert.equal(res.pngTableCount, 0);
    assert.equal(res.sections[0].file, undefined);
    assert.match(res.sections[0].text, /• \*\*Verse 1\*\* — Japanese: 何も無いけど寂しくなった · English: Nothing is wrong/);
  });

  it("distinguishes checkmarks and crosses even without an emoji font", async () => {
    const [checked, crossed, empty] = await renderTablesToPngs(["✅", "❌", ""].map((status) => ({
      headers: ["Component", "Independent per thread?"],
      alignments: ["left", "center"],
      rows: [["Session ID", status]],
    })));
    assert.notDeepEqual(checked, crossed);
    assert.notDeepEqual(checked, empty);
    assert.notDeepEqual(crossed, empty);
  });

  it("renders a real dark-mode PNG via python/render-table.py for wide CJK/English tables", async () => {
    const wideTable: ParsedMarkdownTable = {
      headers: ["Section", "JP", "English", "Status"],
      alignments: ["left", "left", "left", "center"],
      rows: [
        ["Verse 1", "オマジナイの衣装ひとつ抱いて", "Holding close my lucky little dress", "Locked"],
        ["Chorus", "ささやかな晴れ舞台", "Shining on my little stage", "Locked"],
      ],
    };
    assert.ok(measureCompactTableWidth(wideTable).totalWidth > 38);
    const pngs = await renderTablesToPngs([wideTable]);
    assert.equal(pngs.length, 1);
    assert.ok(pngs[0].byteLength > 2_000, `Expected real PNG >2KB, got ${pngs[0].byteLength}`);
    // Verify PNG magic signature
    assert.deepEqual(Array.from(pngs[0].slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  });
});
