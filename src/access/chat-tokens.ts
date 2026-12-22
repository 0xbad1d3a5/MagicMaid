import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface ChatIdentity {
  laneKey: string;
  ownerUserId: string;
}

/** Programs that get a key of their own instead of a chat's. */
export type ServiceName = "manager" | "lol-tracker";

export function sameSecret(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Signed tokens that say which chat or program is calling. They are derived from one random key that
 * main Teto creates at startup and only ever holds in memory.
 */
export class ChatTokens {
  constructor(private readonly key: Buffer = randomBytes(32)) {
    if (key.length !== 32) throw new Error("The signing key must be 32 bytes.");
  }

  private sign(text: string): string {
    return createHmac("sha256", this.key).update(text).digest("base64url");
  }

  issue(laneKey: string, ownerUserId: string): string {
    const lane = Buffer.from(laneKey, "utf8").toString("base64url");
    return `tj1.${lane}.${ownerUserId}.${this.sign(`${laneKey}|${ownerUserId}`)}`;
  }

  verify(token: string | undefined | null): ChatIdentity | null {
    const parts = token?.trim().split(".") ?? [];
    if (parts.length !== 4 || parts[0] !== "tj1" || !/^\d{17,22}$/.test(parts[2])) return null;
    const laneKey = Buffer.from(parts[1], "base64url").toString("utf8");
    if (!sameSecret(this.sign(`${laneKey}|${parts[2]}`), parts[3])) return null;
    return { laneKey, ownerUserId: parts[2] };
  }

  issueService(name: ServiceName): string {
    return `ts1.${name}.${this.sign(`service:${name}`)}`;
  }

  verifyService(name: ServiceName, token: string | undefined | null): boolean {
    return sameSecret(this.issueService(name), token?.trim() ?? "");
  }
}

export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.replace(/^Bearer\s+/i, "").trim() || undefined;
}
