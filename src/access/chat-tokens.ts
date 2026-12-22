import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface ChatIdentity {
  laneKey: string;
  ownerUserId: string;
}

/**
 * Signed tokens that tie a chat's MCP servers to that chat and its owner, so Teto's local API can tell
 * who is calling without trusting an ID supplied by the caller.
 */
export class ChatTokens {
  private readonly secret: Buffer;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    const secretPath = path.join(dataDir, "jobs-secret");
    const existing = existsSync(secretPath) ? readFileSync(secretPath, "utf8").trim() : "";
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      this.secret = Buffer.from(existing, "hex");
      return;
    }
    this.secret = randomBytes(32);
    writeFileSync(secretPath, this.secret.toString("hex"), { encoding: "utf8", mode: 0o600 });
  }

  private sign(laneKey: string, ownerUserId: string): string {
    return createHmac("sha256", this.secret).update(`${laneKey}|${ownerUserId}`).digest("base64url");
  }

  issue(laneKey: string, ownerUserId: string): string {
    const lane = Buffer.from(laneKey, "utf8").toString("base64url");
    return `tj1.${lane}.${ownerUserId}.${this.sign(laneKey, ownerUserId)}`;
  }

  verify(token: string | undefined | null): ChatIdentity | null {
    const parts = token?.trim().split(".") ?? [];
    if (parts.length !== 4 || parts[0] !== "tj1" || !/^\d{17,22}$/.test(parts[2])) return null;
    const laneKey = Buffer.from(parts[1], "base64url").toString("utf8");
    const expected = Buffer.from(this.sign(laneKey, parts[2]));
    const given = Buffer.from(parts[3]);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    return { laneKey, ownerUserId: parts[2] };
  }
}

export function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.replace(/^Bearer\s+/i, "").trim() || undefined;
}
