import { randomBytes } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const JOBS_MCP_SERVER_NAME = "jobs";

export const JOBS_MCP_TOOL_NAMES = [
  "jobs-background_job_wait",
  "jobs-background_job_list",
  "jobs-background_job_status",
  "jobs-background_job_release",
  "jobs-background_job_stop",
  "jobs-background_request_cancel",
] as const;

export const JOBS_ADMIN_RUN_TOOL_NAME = "jobs-run_command";

export const RUN_COMMAND_GUIDANCE =
  "Returns stdout/stderr when the command finishes. If it is still running after wait_seconds (max and default 120), " +
  "Teto does NOT stop it: it becomes a tracked background job and you get a job_id. Never re-run a command that is still running. " +
  "Teto resumes your request automatically when the job exits, so after starting long work just end your turn with a short status. " +
  "Teto never kills commands on a timer; bound runtime yourself (e.g. `timeout 600 cmd`) if you want a hard limit. " +
  "For work that continues somewhere Teto can't see (e.g. `nohup` on a remote host over SSH), use background_job_wait with a check command.";

export const WAIT_DESCRIPTION =
  "Tell Teto your request isn't finished and what to wait for. Teto keeps the user's request open, checks without calling you " +
  "(adaptive backoff: 1s at first, up to 30m after hours), and resumes you in this conversation when the condition is met — failures wake you early. " +
  "Use this instead of sleeping/polling in your turn and instead of telling the user to ask again later. " +
  "Wait on: job_ids (background jobs from run_command), checks (commands Teto runs for you), and/or wake_after_seconds (a timed check-in, no process needed). " +
  "A check command must print `TETO_DONE exit=<code>` when the work has finished (with its real exit code) or `TETO_PENDING <short progress>` while it hasn't; " +
  "any other output means 'couldn't check' and is retried. Checks must be read-only and safe to repeat — never relaunch work from a check. " +
  "Example for remote work started with `nohup ... ; echo $? > ~/jobs/x.exit` or in tmux: " +
  "`ssh host 'if [ -f ~/jobs/x.exit ]; then echo TETO_DONE exit=$(cat ~/jobs/x.exit); else echo TETO_PENDING $(tail -n1 ~/jobs/x.log); fi'`. " +
  "Services meant to keep running (servers, tunnels, VPNs) are done once verified working: release them instead of waiting. " +
  "After calling this, do any other necessary work, then end your turn with a brief status; it is posted as a progress update and the request stays open.";

export function newClientJobId(): string {
  return `j${randomBytes(5).toString("hex").slice(0, 7)}`;
}

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

export class JobsApiUnreachableError extends Error {}

export function createJobsApiClient(options: { apiUrl?: string; token?: string; fetchFn?: typeof fetch }) {
  const base = options.apiUrl?.trim().replace(/\/+$/, "");
  const token = options.token?.trim();
  const fetchFn = options.fetchFn ?? fetch;
  const enabled = Boolean(base && token);
  const call = async (action: string, body: Record<string, unknown>): Promise<unknown> => {
    if (!base || !token) throw new Error("Background jobs are not configured for this session.");
    let res: Response;
    try {
      res = await fetchFn(`${base}/jobs/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new JobsApiUnreachableError(err instanceof Error ? err.message : String(err));
    }
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `Teto jobs API returned HTTP ${res.status}`;
      throw new Error(msg);
    }
    return parsed;
  };
  return { enabled, call };
}

export type JobsApiClient = ReturnType<typeof createJobsApiClient>;

export async function runToolCall(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    if (err instanceof JobsApiUnreachableError) {
      return fail(`Couldn't reach Teto (it may be restarting): ${err.message}. Retry in a few seconds.`);
    }
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** Starts a managed command; a lost connection never leads to a blind re-run. */
export async function runManagedCommand(
  api: JobsApiClient,
  input: { command: string; workdir?: string; wait_seconds?: number; label?: string },
): Promise<CallToolResult> {
  const jobId = newClientJobId();
  try {
    return ok(await api.call("run", { ...input, job_id: jobId }));
  } catch (err) {
    if (err instanceof JobsApiUnreachableError) {
      return fail(
        `Lost the connection to Teto while starting/running this command (job_id ${jobId}). It may still be running and tracked. ` +
          `Do NOT run it again; check with background_job_status job_id=${jobId} in a few seconds.`,
      );
    }
    return fail(err instanceof Error ? err.message : String(err));
  }
}
