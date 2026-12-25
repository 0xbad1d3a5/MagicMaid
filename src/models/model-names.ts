/**
 * Copilot's model IDs put the parts in different orders ("claude-opus-5.6", "gpt-6.3-astra", "mai-code-2-flash"). Here
 * every model is `name-version` instead. This only looks at how IDs are built, so new models need no changes.
 */

const isVersion = (part: string) => /^\d+(?:\.\d+)*$/.test(part);

/** Lowercase parts, with versions written like "5-6" as "5.6". */
function partsOf(text: string): string[] {
  return text
    .trim()
    .toLowerCase()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .reduce<string[]>((parts, part) => {
      const last = parts.at(-1);
      if (last && /^\d{1,2}$/.test(last) && /^\d{1,2}$/.test(part)) parts[parts.length - 1] = `${last}.${part}`;
      else parts.push(part);
      return parts;
    }, []);
}

/** "gpt-6.3-astra" -> "astra-6.3". The provider stays when there's no other name: "grok-4.7", "gpt-4o", "deepseek-r2". */
export function shortModelName(model: string): string {
  const parts = partsOf(model);
  const names = parts.filter((part) => !isVersion(part));
  const [provider, ...rest] = names;
  const canDrop = provider !== undefined && !/\d/.test(provider) && rest.some((part) => /^[a-z]+$/.test(part));
  return [...(canDrop ? rest : names), ...parts.filter(isVersion)].join("-");
}

/** Short names by model ID. Models that would get the same one keep their full ID. */
export function shortModelNames(catalog: readonly string[]): Map<string, string> {
  const ids = [...new Map(catalog.map((id) => [id.trim().toLowerCase(), id.trim()])).values()].filter(Boolean);
  const taken = new Map<string, number>();
  for (const id of ids) taken.set(shortModelName(id), (taken.get(shortModelName(id)) ?? 0) + 1);
  return new Map(ids.map((id) => [id, taken.get(shortModelName(id)) === 1 ? shortModelName(id) : id]));
}

/** For next to the company icon: "gpt-6.3-astra" -> "Astra 6.3". */
export function modelTitle(model: string | null | undefined): string {
  if (!model?.trim()) return "Default";
  return shortModelName(model)
    .split("-")
    .map((part) => (part === "gpt" ? "GPT" : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

/** Who makes a model, by how its ID starts. The order is the one in lists. */
const COMPANIES = [
  { name: "Gemini", icon: "co_gemini", ids: /^gemini|gemini-/ },
  { name: "Claude", icon: "co_claude", ids: /^claude|claude-/ },
  { name: "OpenAI", icon: "co_openai", ids: /^(?:gpt|o[134]|codex)/ },
  { name: "Microsoft", icon: "co_mai", ids: /^mai/ },
  { name: "xAI", icon: "co_grok", ids: /^grok/ },
  { name: "Other", icon: "co_unknown", ids: /^/ },
] as const;

export type ModelCompany = (typeof COMPANIES)[number];

export function companyOf(model: string | null | undefined): ModelCompany {
  const id = (model ?? "").trim().toLowerCase();
  return COMPANIES.find(({ ids }) => ids.test(id))!;
}

/** Companies with their models, in list order. Leaves out companies without any. */
export function groupByCompany(models: readonly string[]): Array<{ company: ModelCompany; models: string[] }> {
  return COMPANIES.map((company) => ({ company, models: models.filter((model) => companyOf(model) === company) })).filter(
    (group) => group.models.length > 0,
  );
}

export type ResolveModelResult =
  | { status: "matched"; model: string }
  | { status: "unvalidated"; model: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "not_found"; available: string[] };

/**
 * Finds the model someone means: its ID, its short name, or any of its parts in any order ("6.3 astra", "opus5.6").
 * A name without a version means the newest one.
 */
export function resolveModelFromCatalog(input: string, catalog: readonly string[]): ResolveModelResult {
  const raw = input.trim();
  if (catalog.length === 0) return { status: "unvalidated", model: raw };
  const shortNames = shortModelNames(catalog);
  const models = [...shortNames.keys()];
  const wanted = raw.toLowerCase();
  const exact = models.find((id) => id.toLowerCase() === wanted) ?? models.find((id) => shortNames.get(id) === wanted);
  if (exact) return { status: "matched", model: exact };

  for (const text of [raw, raw.replace(/([a-z]{2,})(\d)/gi, "$1-$2")]) {
    const parts = partsOf(text);
    const matches = parts.length > 0 ? models.filter((id) => parts.every((part) => partsOf(id).includes(part))) : [];
    if (matches.length === 0) continue;
    // "sol-5.6" means that one, and not "sol-fast-5.6".
    const fewest = Math.min(...matches.map((id) => partsOf(id).length));
    const closest = matches.filter((id) => partsOf(id).length === fewest);
    const nameOf = (id: string) => partsOf(id).filter((part) => !isVersion(part)).join("-");
    if (closest.some((id) => nameOf(id) !== nameOf(closest[0]))) return { status: "ambiguous", candidates: closest };
    const versionOf = (id: string) => partsOf(id).filter(isVersion).join("-");
    const [newest] = closest.sort((a, b) => versionOf(b).localeCompare(versionOf(a), "en", { numeric: true }));
    return { status: "matched", model: newest };
  }
  return { status: "not_found", available: models };
}
