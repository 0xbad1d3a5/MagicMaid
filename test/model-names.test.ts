import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { modelTitle, resolveModelFromCatalog, shortModelName, shortModelNames } from "../dist/models/model-names.js";

const CATALOG = [
  "auto", "claude-sonnet-5.5", "claude-sonnet-5", "claude-opus-5.6", "claude-opus-5.5", "claude-haiku-4.5", "gpt-6.3-astra", "gpt-6.2-astra",
  "gpt-6-astra", "gpt-6.2-sol", "gpt-5.6-sol", "gpt-5.6-sol-fast", "gpt-5.3-codex", "mai-code-2", "mai-code-2-flash", "mai-code-2.1", "grok-4.7",
];

/** What typing something selects, or the choices when it isn't clear. */
function pick(input: string, catalog = CATALOG): string | string[] {
  const result = resolveModelFromCatalog(input, catalog);
  if (result.status === "ambiguous") return result.candidates;
  return result.status === "matched" ? result.model : result.status;
}

describe("Model names", () => {
  it("puts the name first and the version last, whatever order Copilot uses", () => {
    for (const [id, short, title] of [
      ["claude-opus-5.6", "opus-5.6", "Opus 5.6"],
      ["gpt-6.3-astra", "astra-6.3", "Astra 6.3"],
      ["gpt-5.6-sol-fast", "sol-fast-5.6", "Sol Fast 5.6"],
      ["mai-code-2-flash", "code-flash-2", "Code Flash 2"],
      ["gemini-4-neon", "neon-4", "Neon 4"],
      ["claude-3.5-sonnet", "sonnet-3.5", "Sonnet 3.5"],
      ["claude-opus-5-7-20270101", "opus-5.7-20270101", "Opus 5.7 20270101"],
      ["newlab-7-comet", "comet-7", "Comet 7"],
      // Nothing else to call them by.
      ["grok-4.7", "grok-4.7", "Grok 4.7"],
      ["gpt-4o", "gpt-4o", "GPT 4o"],
      ["o5-mini", "o5-mini", "O5 Mini"],
      ["deepseek-r2", "deepseek-r2", "Deepseek R2"],
      ["auto", "auto", "Auto"],
    ]) {
      assert.equal(shortModelName(id), short);
      assert.equal(modelTitle(id), title);
    }
  });

  it("keeps the full ID when two models would get the same short name", () => {
    assert.deepEqual([...shortModelNames(["claude-nova-6", "gpt-6-nova", "gpt-6.3-astra"]).values()], ["claude-nova-6", "gpt-6-nova", "astra-6.3"]);
    assert.deepEqual(pick("nova-6", ["claude-nova-6", "gpt-6-nova"]), ["claude-nova-6", "gpt-6-nova"]);
  });

  it("finds every model by its ID, its short name and its parts in any order", () => {
    for (const [id, short] of shortModelNames(CATALOG)) {
      for (const input of [id, id.toUpperCase(), short, id.split("-").reverse().join("-"), short.replaceAll("-", " ")]) assert.equal(pick(input), id, input);
    }
    assert.equal(pick("opus5.6"), "claude-opus-5.6");
    assert.equal(pick("opus-5-6"), "claude-opus-5.6");
    assert.equal(pick("opus-5.6", ["claude-opus-5-6"]), "claude-opus-5-6");
  });

  it("takes the newest without a version, and asks when different models fit", () => {
    for (const [input, model] of [
      ["opus", "claude-opus-5.6"], ["sonnet", "claude-sonnet-5.5"], ["astra", "gpt-6.3-astra"], ["sol", "gpt-6.2-sol"],
      ["code", "mai-code-2.1"], ["flash", "mai-code-2-flash"], ["fast", "gpt-5.6-sol-fast"], ["grok", "grok-4.7"],
    ]) {
      assert.equal(pick(input), model, input);
    }
    assert.equal(pick("astra", [...CATALOG, "gpt-6.10-astra", "gpt-6.11-astra-preview"]), "gpt-6.10-astra", "a new version needs no changes here");
    assert.deepEqual(pick("6.2"), ["gpt-6.2-astra", "gpt-6.2-sol"]);
    assert.ok(Array.isArray(pick("claude")));
    for (const input of ["opus-9", "opus-6.5", "nonexistent"]) assert.equal(pick(input), "not_found", input);
  });
});
