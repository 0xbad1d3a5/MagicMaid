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
} from "./bridge/docker-sandbox.js";

export const SANDBOX_MCP_SERVER_NAME = "sandbox";

export const SANDBOX_MCP_TOOL_NAMES = [
  "sandbox-run_command",
  "sandbox-read_file",
  "sandbox-write_file",
  "sandbox-list_files",
  "sandbox-sandbox_info",
] as const;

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

export function createSandboxMcpServer(sandbox: DockerSandbox): McpServer {
  const server = new McpServer({
    name: SANDBOX_MCP_SERVER_NAME,
    version: "1.0.0",
  });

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

  const server = createSandboxMcpServer(sandbox);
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
