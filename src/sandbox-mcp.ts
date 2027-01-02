#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_DISK_LIMIT_MB,
  DEFAULT_SANDBOX_DOCKER_BACKEND,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_MEMORY,
  DEFAULT_SANDBOX_NETWORK,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_WORKSPACE_MODE,
  DEFAULT_SANDBOX_WSL_DISTRO,
  DockerSandbox,
  type SandboxDockerBackendType,
  type SandboxWorkspaceModeType,
} from "./sandbox/docker-sandbox.js";
import { MAX_IMAGE_BYTES, rebuildImage } from "./sandbox/safe-image.js";
import {
  RUN_COMMAND_GUIDANCE,
  createJobsApiClient,
  runManagedCommand,
} from "./jobs/job-tools.js";

export const SANDBOX_MCP_SERVER_NAME = "sandbox";

export const SANDBOX_MCP_TOOL_NAMES = [
  "sandbox-run_command",
  "sandbox-read_file",
  "sandbox-view_image",
  "sandbox-write_file",
  "sandbox-list_files",
  "sandbox-sandbox_info",
  "sandbox-read_channel",
  "sandbox-schedule_create",
  "sandbox-schedule_list",
  "sandbox-schedule_delete",
] as const;

export interface SandboxMcpScheduleOptions {
  magicMaidApiUrl?: string;
  /** Identifies this chat and its owner to Teto's local API. */
  chatToken?: string;
  /** Run commands as tracked jobs that move to the background when they take long. */
  jobsEnabled?: boolean;
  fetchFn?: typeof fetch;
}

const snowflakeSchema = z
  .string()
  .trim()
  .regex(/^\d{17,22}$/, "Must be a valid Discord snowflake ID (17-22 digits).");

function ok(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function fail(err: unknown): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
  };
}

async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

export function createSandboxMcpServer(
  sandbox: DockerSandbox,
  options: SandboxMcpScheduleOptions = {},
): McpServer {
  const server = new McpServer({
    name: SANDBOX_MCP_SERVER_NAME,
    version: "1.0.0",
  });

  const jobsApi = createJobsApiClient({
    apiUrl: options.magicMaidApiUrl,
    token: options.jobsEnabled ? options.chatToken : undefined,
    fetchFn: options.fetchFn,
  });

  if (jobsApi.enabled) {
    server.registerTool(
      "run_command",
      {
        title: "Run Sandbox Command",
        description:
          "Execute a bash command inside your isolated Linux Docker sandbox container (non-root, /workspace persistent directory, no host access). " +
          RUN_COMMAND_GUIDANCE,
        inputSchema: {
          command: z.string().min(1).describe("Bash command to execute inside the sandbox container (stdin is empty)."),
          workdir: z
            .string()
            .optional()
            .describe("Working directory inside the container (defaults to /workspace)."),
          wait_seconds: z
            .number()
            .min(1)
            .max(120)
            .optional()
            .describe("How long to wait for it to finish before it becomes a background job (default/max 120)."),
          label: z.string().max(80).optional().describe("Short label shown on Discord (e.g. 'Nightly benchmark')."),
        },
      },
      async (input) => runManagedCommand(jobsApi, input),
    );
  } else {
    server.registerTool(
      "run_command",
      {
        title: "Run Sandbox Command",
        description:
          "Execute a bash command inside your isolated Linux Docker sandbox container (non-root, /workspace persistent directory, no host access).",
        inputSchema: {
          command: z.string().min(1).describe("Bash command to execute inside the sandbox container."),
          workdir: z
            .string()
            .optional()
            .describe("Working directory inside the container (defaults to /workspace)."),
          timeout_seconds: z
            .number()
            .min(1)
            .max(120)
            .optional()
            .describe("Command timeout in seconds (1-120, default 30)."),
        },
      },
      async ({ command, workdir, timeout_seconds }) =>
        runTool(() => sandbox.exec(command, { workdir, timeoutSeconds: timeout_seconds })),
    );
  }

  server.registerTool(
    "read_file",
    {
      title: "Read Sandbox File",
      description:
        "Read a text file inside your isolated Linux Docker sandbox container. Relative paths resolve under /workspace.",
      inputSchema: {
        path: z.string().min(1).describe("File path inside the sandbox container (relative to /workspace or absolute)."),
        start_line: z.number().int().min(1).optional().describe("Optional 1-based start line."),
        end_line: z.number().int().min(1).optional().describe("Optional 1-based inclusive end line."),
      },
    },
    async ({ path: filePath, start_line, end_line }) =>
      runTool(() => sandbox.readFile(filePath, { startLine: start_line, endLine: end_line })),
  );

  // One at a time, so a chat can't start many containers at once.
  let lastImage: Promise<unknown> = Promise.resolve();
  server.registerTool(
    "view_image",
    {
      title: "View Sandbox Image",
      description:
        "See a PNG, JPEG or WebP file from your sandbox as an image, for example a screenshot or chart you made there. " +
        "Convert other files to an image first, such as a PDF page or a video frame. Large images are shown smaller, so for details crop the part you need.",
      inputSchema: {
        path: z.string().min(1).describe("Image path inside the sandbox container (relative to /workspace or absolute)."),
      },
    },
    async ({ path: filePath }) => {
      const image = lastImage.then(async () => rebuildImage(sandbox.dockerRunner, await sandbox.readBytes(filePath, MAX_IMAGE_BYTES)));
      lastImage = image.catch(() => {});
      try {
        const { png, width, height, originalWidth, originalHeight } = await image;
        const shown = width === originalWidth ? "" : `, shown at ${width}x${height}`;
        return {
          content: [
            { type: "text", text: `${filePath}: ${originalWidth}x${originalHeight}${shown}` },
            { type: "image", data: png.toString("base64"), mimeType: "image/png" },
          ],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "write_file",
    {
      title: "Write Sandbox File",
      description:
        "Create or overwrite a file under /workspace inside your isolated Linux Docker sandbox container.",
      inputSchema: {
        path: z.string().min(1).describe("File path under /workspace (relative paths resolve to /workspace)."),
        content: z.string().describe("Full UTF-8 text content to write."),
      },
    },
    async ({ path: filePath, content }) => runTool(() => sandbox.writeFile(filePath, content)),
  );

  server.registerTool(
    "list_files",
    {
      title: "List Sandbox Files",
      description:
        "List files and directories inside your isolated Linux Docker sandbox container (defaults to /workspace).",
      inputSchema: {
        path: z.string().optional().describe("Directory path inside the container (defaults to /workspace)."),
        max_depth: z.number().int().min(1).max(5).optional().describe("Directory depth (1-5, default 2)."),
      },
    },
    async ({ path: dirPath, max_depth }) =>
      runTool(() => sandbox.listFiles(dirPath, { maxDepth: max_depth })),
  );

  server.registerTool(
    "sandbox_info",
    {
      title: "Get Sandbox Info",
      description:
        "Return status, resource limits, network mode, and workspace path for your isolated Linux Docker sandbox container.",
    },
    async () =>
      runTool(async () => {
        await sandbox.ensureRunning();
        return sandbox.getInfo();
      }),
  );

  const apiBase = options.magicMaidApiUrl?.trim().replace(/\/+$/, "");
  const chatToken = options.chatToken?.trim();
  const fetchFn = options.fetchFn ?? fetch;

  const callTetoApi = async (
    method: "GET" | "POST" | "DELETE",
    urlPath: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!apiBase || !chatToken) {
      throw new Error("Teto can't be reached from this chat.");
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${chatToken}`,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const res = await fetchFn(`${apiBase}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `Teto returned HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    return parsed;
  };

  server.registerTool(
    "read_channel",
    {
      title: "Read This Discord Channel",
      description:
        "Read earlier messages in the Discord channel or thread this chat is in, newest first. It can't read any other channel. " +
        "Use it when a request refers to something you don't have.",
      inputSchema: {
        before: snowflakeSchema.optional().describe("Only messages before this message ID. Use the oldest one you have to read further back."),
        around: snowflakeSchema.optional().describe("Messages around this message ID, instead of before."),
        limit: z.number().int().min(1).max(50).optional().describe("How many messages (1-50, default 25)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ before, around, limit }) =>
      runTool(() => {
        const query = new URLSearchParams(Object.entries({ before, around, limit }).flatMap(([name, value]) => (value ? [[name, String(value)]] : [])));
        return callTetoApi("GET", `/channel/messages?${query}`);
      }),
  );

  server.registerTool(
    "schedule_create",
    {
      title: "Create Scheduled Task",
      description:
        "Create a one-shot, interval, or cron scheduled task scoped strictly to your own Discord session, sandbox, and permissions. Only call this tool when the user explicitly uses `!schedule create <request>` (do not create schedules from normal chat without `!schedule create`). Threads with active schedules are automatically pinned until their tasks finish or are deleted.",
      inputSchema: {
        name: z.string().trim().min(1).max(100).describe("Short human-readable task name."),
        channel_id: snowflakeSchema.describe("Target Discord channel or thread ID (must be an allowed channel or your own thread)."),
        action_kind: z
          .enum(["message", "prompt"])
          .describe("'message' posts text directly to Discord (no LLM); 'prompt' triggers a Copilot turn in your sandboxed session."),
        payload: z.string().trim().min(1).max(4000).describe("Message text or Copilot prompt to run when triggered."),
        schedule_kind: z.enum(["once", "interval", "cron"]).describe("Schedule type."),
        run_at: z
          .string()
          .optional()
          .describe("ISO 8601 UTC timestamp for 'once' schedules (e.g. '2026-12-16T17:00:00Z')."),
        every_minutes: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Interval in whole minutes (>= 1) for 'interval' schedules."),
        cron: z
          .string()
          .optional()
          .describe("Standard 5-field cron expression (minute hour dom month dow) for 'cron' schedules."),
        timezone: z
          .string()
          .optional()
          .describe("IANA timezone for 'cron' schedules (e.g. 'America/Los_Angeles')."),
        dm_owner: z
          .boolean()
          .optional()
          .describe("Also DM you when a message, result or failure is posted (default: true)."),
      },
    },
    async ({
      name,
      channel_id,
      action_kind,
      payload,
      schedule_kind,
      run_at,
      every_minutes,
      cron,
      timezone,
      dm_owner,
    }) =>
      runTool(() =>
        callTetoApi("POST", "/schedules", {
          name,
          channel_id,
          action_kind,
          payload,
          schedule_kind,
          run_at,
          every_ms: every_minutes !== undefined ? every_minutes * 60_000 : undefined,
          cron,
          timezone,
          dm_owner,
        }),
      ),
  );

  server.registerTool(
    "schedule_list",
    {
      title: "List Your Scheduled Tasks",
      description: "List your own active scheduled tasks (optionally filtered by channel_id).",
      inputSchema: {
        channel_id: snowflakeSchema.optional().describe("Optional Discord channel or thread ID filter."),
      },
    },
    async ({ channel_id }) =>
      runTool(() => {
        const qs = channel_id ? `?channel_id=${encodeURIComponent(channel_id)}` : "";
        return callTetoApi("GET", `/schedules${qs}`);
      }),
  );

  server.registerTool(
    "schedule_delete",
    {
      title: "Delete Scheduled Task",
      description: "Delete one of your active scheduled tasks by ID. Auto-unpins its thread if no other schedules remain and it was not manually pinned.",
      inputSchema: {
        id: z.string().trim().min(1).describe("Schedule ID (e.g. 'sch_a1b2c3d4')."),
      },
    },
    async ({ id }) =>
      runTool(() => callTetoApi("DELETE", `/schedules/${encodeURIComponent(id)}`)),
  );

  return server;
}

async function main(): Promise<void> {
  const userId = process.env.SANDBOX_USER_ID?.trim();
  const workspaceDir = process.env.SANDBOX_WORKSPACE_DIR?.trim();
  if (!userId || !workspaceDir) {
    process.stderr.write("[sandbox-mcp] SANDBOX_USER_ID and SANDBOX_WORKSPACE_DIR are required.\n");
    process.exit(1);
  }

  const parsedPids = Number.parseInt(process.env.SANDBOX_PIDS_LIMIT ?? "", 10);
  const parsedDiskMb = Number.parseInt(process.env.SANDBOX_DISK_LIMIT_MB ?? "", 10);
  const rawBackend = process.env.SANDBOX_DOCKER_BACKEND?.trim().toLowerCase();
  const dockerBackend: SandboxDockerBackendType =
    rawBackend === "wsl" ? "wsl" : DEFAULT_SANDBOX_DOCKER_BACKEND;
  const rawWorkspaceMode = process.env.SANDBOX_WORKSPACE_MODE?.trim().toLowerCase();
  const workspaceMode: SandboxWorkspaceModeType =
    rawWorkspaceMode === "volume" ? "volume" : DEFAULT_SANDBOX_WORKSPACE_MODE;
  const dns = (process.env.SANDBOX_DNS ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  let extraMounts: string[] = [];
  const rawExtraMounts = process.env.SANDBOX_EXTRA_MOUNTS?.trim();
  if (rawExtraMounts) {
    try {
      const parsed = JSON.parse(rawExtraMounts) as unknown;
      if (Array.isArray(parsed)) {
        extraMounts = parsed
          .filter((m): m is string => typeof m === "string")
          .map((m) => m.trim())
          .filter(Boolean);
      }
    } catch {
      // Ignore malformed SANDBOX_EXTRA_MOUNTS
    }
  }
  const sandbox = new DockerSandbox({
    userId,
    workspaceDir,
    workspaceMode,
    image: process.env.SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE,
    network: process.env.SANDBOX_NETWORK?.trim() || DEFAULT_SANDBOX_NETWORK,
    dns,
    extraMounts,
    memory: process.env.SANDBOX_MEMORY?.trim() || DEFAULT_SANDBOX_MEMORY,
    cpus: process.env.SANDBOX_CPUS?.trim() || DEFAULT_SANDBOX_CPUS,
    pidsLimit: Number.isFinite(parsedPids) && parsedPids > 0 ? parsedPids : DEFAULT_SANDBOX_PIDS_LIMIT,
    diskLimitMb:
      Number.isFinite(parsedDiskMb) && parsedDiskMb > 0
        ? parsedDiskMb
        : DEFAULT_SANDBOX_DISK_LIMIT_MB,
    dockerBackend,
    wslDistro: process.env.SANDBOX_WSL_DISTRO?.trim() || DEFAULT_SANDBOX_WSL_DISTRO,
    dockerHost: process.env.SANDBOX_DOCKER_HOST?.trim() || undefined,
  });

  const server = createSandboxMcpServer(sandbox, {
    magicMaidApiUrl: process.env.MAGIC_MAID_API_URL?.trim() || undefined,
    chatToken: process.env.MAGIC_MAID_CHAT_TOKEN?.trim() || undefined,
    jobsEnabled: process.env.MAGIC_MAID_JOBS_ENABLED === "true",
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  main().catch((err) => {
    process.stderr.write(
      `[sandbox-mcp] Fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
