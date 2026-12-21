import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolvePythonExecutable, resolvePythonHelperPath } from "../paths.js";
import { DockerSandbox } from "../bridge/docker-sandbox.js";
import type { RolePermissionProfile } from "../bridge/bridge-roles.js";
import type { ScheduledTask } from "./scheduler.js";
import {
  automationFor, parseReview, reviewInstructions, SCHEDULE_NO_REPLY, type Observation, type Program, type ScheduledRun,
} from "./automation.js";

export interface CollectorContext {
  permissions: RolePermissionProfile;
  catalog: () => Promise<string[]>;
  signal: AbortSignal;
}

function sshTarget(payload: string): string[] {
  // Only accept a literal, non-interactive sandbox target; never pass prompt text to a shell.
  const match = /`ssh -F \/workspace\/\.ssh\/config (?:-o (?:BatchMode=yes|ConnectTimeout=\d+) )*(?:-o User=([a-zA-Z0-9_:.-]+) )?([a-zA-Z0-9][a-zA-Z0-9.-]*)`/.exec(payload);
  if (!match) throw new Error("No supported explicit SSH log target.");
  return [match[1] ?? "", match[2]];
}

function explicitlyNamed(payload: string, name: string): boolean {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s\`'"(])${literal}(?=$|[\\s\`'",;:)]|\\.(?:\\s|$))`).test(payload);
}

async function collectText(
  task: ScheduledTask, program: Exclude<Program, { source: "catalog" }>, ctx: CollectorContext,
): Promise<string> {
  const { permissions, signal } = ctx;
  const sandbox = permissions.sandbox;
  const remote = program.source === "ssh-log";
  const file = program.path;
  if (!explicitlyNamed(task.payload, file) || file.split(/[\\/]/).some((part) => part.trim().startsWith(".")) ||
      (!remote && (/^[\\/]/.test(file) && !(sandbox && file.startsWith("/workspace/"))))) {
    throw new Error("Collector must use an explicit workspace file or named remote log.");
  }
  if (remote && (!sandbox || sandbox.network === "none")) throw new Error("SSH log collection requires an authorized network sandbox.");
  if (program.source === "file" && program.when === "contains" && !program.contains) {
    throw new Error("Missing file match text.");
  }
  const input = JSON.stringify({ path: file, ssh: remote ? sshTarget(task.payload) : null });
  const helper = resolvePythonHelperPath("schedule-collect.py");
  if (permissions.role === "user") {
    if (!sandbox || permissions.sandboxMode !== "docker" || !permissions.allowTools?.includes("sandbox") ||
        permissions.denyTools?.some((tool) => /sandbox|^\*$/.test(tool))) {
      throw new Error("Sandbox collector is not available to this owner.");
    }
    const docker = new DockerSandbox({ ...sandbox, userId: task.owner_user_id });
    return docker.collectScheduledText(readFileSync(helper, "utf8"), input, signal);
  }
  if (permissions.restricted || !permissions.autoApprovePermissions || remote) {
    throw new Error("Host collector is not permitted for this task.");
  }
  return new Promise<string>((resolve, reject) => {
    const child = execFile(resolvePythonExecutable(), ["-I", "-S", "-X", "utf8", helper], {
      cwd: permissions.cwd, timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true, signal,
    }, (err, stdout) => {
      if (err) reject(new Error(`Workspace file check failed (${err.code ?? err.signal ?? "read error"}).`));
      else resolve(stdout);
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

export async function runCollector(
  task: ScheduledTask, program: Program, ctx: CollectorContext, previous?: string,
): Promise<Observation> {
  ctx.signal.throwIfAborted();
  const owner = `<@${task.owner_user_id}>`;
  if (program.action === "complete" && !/\b(retire|stop|delete|remove|cancel|until)\b/i.test(task.payload)) {
    throw new Error("The original request does not authorize completion.");
  }
  if (program.source === "catalog") {
    const model = program.model.toLowerCase();
    const named = model.split("-").join(" ");
    if (!ctx.permissions.canManageModel || !/\b(?:models?|copilot|catalog)\b/i.test(task.payload) ||
        !(explicitlyNamed(task.payload.toLowerCase(), model) || explicitlyNamed(task.payload.toLowerCase(), named))) {
      throw new Error("The requested model is not in the original task.");
    }
    const models = await ctx.catalog();
    ctx.signal.throwIfAborted();
    if (!models.some((id) => id.trim() && id !== "auto")) throw new Error("No Copilot model catalog returned.");
    const found = models.find((id) => {
      const key = id.toLowerCase();
      return key === model || key.startsWith(`${model}-`) || key.startsWith(`${model}.`);
    });
    const data = JSON.stringify({ checked: models.length, match: found ?? null });
    return found
      ? { action: program.action, message: `${owner} Copilot model \`${found}\` is available.`, data }
      : { action: "silent", message: "", data };
  }

  const text = await collectText(task, program, ctx);
  ctx.signal.throwIfAborted();
  const state = createHash("sha256").update(text).digest("hex");
  const data = text.slice(-6000);
  if (program.source === "file" &&
      ((program.when === "changed" && (!previous || previous === state)) ||
       (program.when === "contains" && program.contains && !text.includes(program.contains)))) {
    return { action: "silent", message: "", state, data };
  }
  return { action: program.action, message: `${owner} File check matched: ${task.name}.`, state, data };
}

export async function prepareRun(
  task: ScheduledTask, run: ScheduledRun, ctx: CollectorContext,
): Promise<{ reply?: string; instructions?: string }> {
  const automation = automationFor(task);
  run.scope = ctx.permissions.role;
  if (automation.program) {
    if (automation.scope !== run.scope) {
      run.scriptError = "Owner role changed; previous automation disabled.";
      throw new Error(run.scriptError);
    }
    run.mode = "hybrid";
    try {
      const observation = await runCollector(task, automation.program, ctx, automation.state);
      run.observation = observation;
      if (!run.review && observation.action !== "analyze") {
        run.mode = "script";
        return { reply: observation.action === "silent" ? SCHEDULE_NO_REPLY : observation.message };
      }
    } catch (err) {
      ctx.signal.throwIfAborted();
      run.scriptError = (err instanceof Error ? err.message : String(err)).slice(0, 250);
      run.review = true;
    }
  }
  return { instructions: reviewInstructions(task, run) };
}

export async function validateReview(
  task: ScheduledTask, run: ScheduledRun, text: string, ctx: CollectorContext,
): Promise<string> {
  const { reply, decision } = parseReview(text);
  if (run.scope !== ctx.permissions.role) throw new Error("Owner role changed during review.");
  const current = task.automation?.program;
  if (decision === "keep" && (!current || run.scriptError)) {
    throw new Error("No working program to retain.");
  }
  if (typeof decision === "object") {
    if (!run.scriptError && JSON.stringify(decision) === JSON.stringify(current)) {
      run.decision = "keep";
      return reply;
    }
    const validation = await runCollector(task, decision, ctx);
    if (!run.scriptError && (decision.source === "catalog" ||
        (decision.source === "file" && decision.when !== "changed" && decision.action !== "analyze")) &&
        (validation.action === "silent") !== (reply === SCHEDULE_NO_REPLY)) {
      throw new Error("Check disagreed with the model result.");
    }
    run.validatedState = validation.state;
  }
  run.decision = decision ?? "model";
  return reply;
}
