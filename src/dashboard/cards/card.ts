import type { DiscordEmbed } from "../../discord/rest-client.js";

export const COLORS = {
  ok: 0x2ecc71,
  /** Healthy and working on something. */
  active: 0x3498db,
  warn: 0xf1c40f,
  degraded: 0xe74c3c,
  unknown: 0x95a5a6,
} as const;

export const MAX_DESCRIPTION_LENGTH = 4096;
/** For all cards of a message together. Discord refuses the message above that. */
export const MAX_CARDS_LENGTH = 6000;

export function lengthOf(cards: readonly DiscordEmbed[]): number {
  return cards.reduce((sum, { title = "", description = "", fields = [] }) =>
    sum + title.length + description.length + fields.reduce((all, { name, value }) => all + name.length + value.length, 0), 0);
}

/**
 * Titles become headings, because Discord shows real titles hardly bigger than text. It drops empty lines after
 * headings, so the space below needs an invisible character.
 */
export function toEmbed({ title, description, ...card }: DiscordEmbed): DiscordEmbed {
  const text = [title && `# ${title}`, description].filter(Boolean).join("\n\u200b\n");
  return { ...card, description: text.slice(0, MAX_DESCRIPTION_LENGTH) };
}
