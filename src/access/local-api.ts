import type { IncomingMessage } from "node:http";
import { can, type Actor } from "./policy.js";

/** Whoever is calling the local API, worked out from their token and nothing else. */
export type ApiCaller = { kind: "chat"; actor: Actor; laneKey: string } | { kind: "lol-tracker" };

type RouteRule =
  /** No token needed. Must not reveal or change anything. */
  | "public"
  /** Any chat; what it can do there depends on its owner. */
  | "chat"
  /** An admin's chat. */
  | "admin"
  /** An admin's chat, or the LoL tracker. */
  | "announce";

/**
 * Every route of the local API. A path missing here can't be reached at all, so a new route has to
 * state who may use it. A trailing slash covers everything below that path.
 */
export const LOCAL_ROUTES: Readonly<Record<string, RouteRule>> = {
  "/health": "public",
  // Takes a one-time code instead of a token (see lol-tracker.ts).
  "/tracker/claim": "public",
  "/mcp": "admin",
  "/jobs/": "chat",
  "/schedules": "chat",
  "/schedules/": "chat",
  "/voice/speak": "announce",
  "/voice/prewarm": "announce",
  "/messages/send": "announce",
};

export function routeRule(pathname: string): RouteRule | null {
  if (Object.hasOwn(LOCAL_ROUTES, pathname)) return LOCAL_ROUTES[pathname];
  const parent = Object.keys(LOCAL_ROUTES).find((p) => p.endsWith("/") && pathname.startsWith(p));
  return parent ? LOCAL_ROUTES[parent] : null;
}

export function isAdminCaller(caller: ApiCaller | null): boolean {
  return caller?.kind === "chat" && can(caller.actor, "teto.api");
}

/** Null when the request may continue. */
export function refuseRoute(pathname: string, caller: ApiCaller | null): { status: number; error: string } | null {
  const rule = routeRule(pathname);
  if (!rule) return { status: 404, error: "Not found" };
  if (rule === "public") return null;
  if (!caller) return { status: 401, error: "A valid Teto token is required." };
  const allowed =
    rule === "chat" ? caller.kind === "chat" : isAdminCaller(caller) || (rule === "announce" && caller.kind === "lol-tracker");
  return allowed ? null : { status: 403, error: "This token can't be used here." };
}

const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

function isLocalUrl(url: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Refuses requests a website sent, including ones that point their own domain at this PC. */
export function isLocalRequest(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  return Boolean(host) && isLocalUrl(`http://${host}`) && (!origin || isLocalUrl(origin));
}
