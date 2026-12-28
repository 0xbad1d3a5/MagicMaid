import type { UserRole } from "../core/config.js";

/**
 * - `own`: only the owner of the chat or item
 * - `own+admin`: the owner, or any admin
 * - `shared`: anyone on Teto's allowlist
 * - `admin`: admins only
 */
export type Rule = "own" | "own+admin" | "shared" | "admin";

/**
 * Who may do what with Teto. Every command, voice action, reaction and API route names one of these
 * actions, and there are no other role checks. What a user's *model* can touch is separate: the sandbox
 * container and Copilot's tool flags limit that (see roles.ts).
 */
export const POLICY = {
  "help.view": "shared",

  "thread.use": "own",
  "thread.open": "own",
  "thread.delete": "own",
  /** Commands about a mentioned person, inside someone else's thread. */
  "thread.manage": "admin",
  "thread.pin": "own",
  "thread.nuke": "own",
  "thread.handoff": "own+admin",
  "channel.nuke": "admin",

  "chat.send": "own",
  /** `!say`: writing in any chat, as yourself. */
  "chat.say": "admin",
  "chat.ask": "own",
  "chat.queue": "own",
  "queue.view": "own+admin",
  "queue.clear": "own+admin",
  "chat.reset": "own",
  "chat.rewind": "own",
  "chat.stop": "own+admin",
  "sandbox.open": "own",
  "sandbox.reset": "own",

  "model.view": "own+admin",
  "model.change": "own+admin",
  "instructions.view": "own+admin",
  "instructions.change": "own+admin",

  "jobs.view": "own+admin",
  "jobs.viewAll": "admin",
  "jobs.release": "own+admin",
  "jobs.stop": "own+admin",

  "schedule.create": "own+admin",
  "schedule.view": "own+admin",
  "schedule.viewAll": "admin",
  "schedule.run": "own+admin",
  "schedule.delete": "own+admin",

  "voice.speak": "shared",
  "voice.mute": "shared",
  "voice.say": "shared",
  "camera.status": "shared",
  "camera.pair": "shared",
  "camera.disconnect": "own+admin",

  "teto.restart": "admin",
  "teto.api": "admin",
} as const satisfies Record<string, Rule>;

export type Action = keyof typeof POLICY;

/** An allowlisted person. Build one only from a trusted ID: a Discord author or speaker, or a chat token. */
export interface Actor {
  userId: string;
  role: UserRole;
}

/** `ownerId` is whoever owns the chat or item. Without one, only rules that ignore ownership can pass. */
export function can(actor: Actor, action: Action, ownerId?: string | null): boolean {
  const isOwner = Boolean(ownerId) && actor.userId === ownerId;
  const isAdmin = actor.role === "admin";
  const rule: Rule = POLICY[action];
  switch (rule) {
    case "own":
      return isOwner;
    case "own+admin":
      return isOwner || isAdmin;
    case "shared":
      return true;
    case "admin":
      return isAdmin;
    default:
      return rule satisfies never;
  }
}

const DENIED: Record<Exclude<Rule, "shared">, string> = {
  own: "⛔ Only the owner can do that.",
  "own+admin": "⛔ Only the owner or an admin can do that.",
  admin: "⛔ Only admins can do that.",
};

export class AccessDeniedError extends Error {
  constructor(readonly action: Action) {
    const rule: Rule = POLICY[action];
    super(rule === "shared" ? "⛔ You can't do that." : DENIED[rule]);
    this.name = "AccessDeniedError";
  }
}

/** An item that doesn't exist or belongs to someone else. The two look the same on purpose. */
export class ItemNotFoundError extends Error {
  constructor(item: string) {
    super(`❌ No ${item} with that ID.`);
    this.name = "ItemNotFoundError";
  }
}

export interface Operation<Call, Result> {
  action: Action;
  owner(call: Call): string | null | undefined;
  /** Set when the call names an item by ID, e.g. "background job". Refusals then read as "not found". */
  item?: string;
  run(call: Call): Result;
}

/**
 * The only way to run an operation. Stays synchronous so commands keep their Discord order
 * (`!reset` followed by a message, for example).
 */
export function execute<Call, Result>(actor: Actor, operation: Operation<Call, Result>, call: Call): Result {
  const ownerId = operation.owner(call);
  if (operation.item && (!ownerId || !can(actor, operation.action, ownerId))) {
    throw new ItemNotFoundError(operation.item);
  }
  if (!can(actor, operation.action, ownerId)) throw new AccessDeniedError(operation.action);
  return operation.run(call);
}
