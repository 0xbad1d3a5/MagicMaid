import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_USER_AVAILABLE_TOOLS,
  DEFAULT_USER_DENY_TOOLS,
  DEFAULT_USER_DISABLED_MCPS,
  type ContextTier,
  type CopilotBridgeConfig,
  type ReasoningEffort,
  type SandboxDockerBackend,
  type SandboxMode,
  type SandboxWorkspaceMode,
  type UserRole,
} from "./config.js";
import type { AcpMcpServerSpec, CopilotAcpRestrictionOptions } from "./copilot-acp.js";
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
  DEFAULT_SANDBOX_WSL_DOCKER_HOST,
  getSandboxContainerName,
  sanitizeSandboxUserId,
} from "./docker-sandbox.js";
import { SANDBOX_MCP_SERVER_NAME, SANDBOX_MCP_TOOL_NAMES } from "./sandbox-mcp.js";

export interface RoleSandboxConfig {
  containerName: string;
  workspaceDir: string;
  workspaceMode: SandboxWorkspaceMode;
  image: string;
  network: string;
  dns: string[];
  extraMounts: string[];
  memory: string;
  cpus: string;
  pidsLimit: number;
  diskLimitMb: number;
  dockerBackend: SandboxDockerBackend;
  wslDistro: string;
  dockerHost?: string;
}

export interface RolePermissionProfile extends CopilotAcpRestrictionOptions {
  role: UserRole;
  sandboxMode: SandboxMode;
  sandbox?: RoleSandboxConfig;
  mcpServers: AcpMcpServerSpec[];
  allowAll: boolean;
  allowAllTools: boolean;
  autoApprovePermissions: boolean;
  canManageModel: boolean;
  canViewAllUsers: boolean;
  canNukeChannel: boolean;
  cwd: string;
}

export interface CopilotPolicyAndModelArgsOptions extends CopilotAcpRestrictionOptions {
  allowAll?: boolean;
  allowAllTools: boolean;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  contextTier?: ContextTier | null;
}

/**
 * Shared policy, tool-restriction, and model flag builder used by both ACP and CLI modes
 * so permission lockdown behavior cannot drift between execution backends.
 */
export function appendCopilotPolicyAndModelArgs(
  args: string[],
  options: CopilotPolicyAndModelArgsOptions,
): string[] {
  if (options.restricted) {
    // Restricted roles never receive --allow-all, --allow-all-tools, or --allow-tool discord.
  } else if (options.allowAll) {
    args.push("--allow-all");
  } else if (options.allowAllTools) {
    args.push("--allow-all-tools");
  } else {
    args.push("--allow-tool", "discord");
  }

  if (options.disallowTempDir) {
    args.push("--disallow-temp-dir");
  }
  if (options.noCustomInstructions) {
    args.push("--no-custom-instructions");
  }
  if (options.disableBuiltinMcps) {
    args.push("--disable-builtin-mcps");
  }
  if (options.disableMcpServers && options.disableMcpServers.length > 0) {
    for (const serverName of options.disableMcpServers) {
      if (serverName.trim()) {
        args.push("--disable-mcp-server", serverName.trim());
      }
    }
  }
  if (options.availableTools && options.availableTools.length > 0) {
    const tools = options.availableTools.map((t) => t.trim()).filter(Boolean);
    if (tools.length > 0) {
      args.push("--available-tools", ...tools);
    }
  }
  if (options.allowTools && options.allowTools.length > 0) {
    const allowed = options.allowTools.map((t) => t.trim()).filter(Boolean);
    if (allowed.length > 0) {
      args.push("--allow-tool", ...allowed);
    }
  }
  if (options.denyTools && options.denyTools.length > 0) {
    const denied = options.denyTools.map((t) => t.trim()).filter(Boolean);
    if (denied.length > 0) {
      args.push("--deny-tool", ...denied);
    }
  }

  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.reasoningEffort) {
    args.push("--reasoning-effort", options.reasoningEffort);
  }
  if (options.contextTier) {
    args.push("--context", options.contextTier);
  }

  return args;
}

export function resolveSandboxMcpScriptPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, "sandbox-mcp.js");
}

export function resolveRolePermissions(
  role: UserRole,
  config: CopilotBridgeConfig,
  userId: string,
): RolePermissionProfile {
  if (role === "admin") {
    return {
      role: "admin",
      sandboxMode: "none",
      mcpServers: [],
      allowAll: config.allowAll,
      allowAllTools: config.allowAllTools,
      autoApprovePermissions: config.allowAll || config.allowAllTools,
      canManageModel: true,
      canViewAllUsers: true,
      canNukeChannel: true,
      restricted: false,
      disallowTempDir: false,
      noCustomInstructions: false,
      disableBuiltinMcps: false,
      disableMcpServers: [],
      availableTools: [],
      allowTools: [],
      denyTools: [],
      cwd: config.cwd,
    };
  }

  const safeUserDir = sanitizeSandboxUserId(userId);
  const sandboxRoot =
    config.sandboxRootDir ?? path.join(path.dirname(config.sessionIdFilePath), "sandboxes");
  const sandboxMode: SandboxMode = config.sandboxMode ?? "docker";
  const baseTools = [...(config.userAvailableTools ?? DEFAULT_USER_AVAILABLE_TOOLS)];

  if (sandboxMode === "docker") {
    const workspaceDir = path.join(sandboxRoot, safeUserDir, "workspace");
    const workspaceMode: SandboxWorkspaceMode =
      config.sandboxWorkspaceMode ?? DEFAULT_SANDBOX_WORKSPACE_MODE;
    const hostCwd = path.join(sandboxRoot, safeUserDir, "host-cwd");
    const image = config.sandboxImage ?? DEFAULT_SANDBOX_IMAGE;
    const network =
      config.sandboxUserNetworks?.[userId]?.trim() ||
      config.sandboxNetwork ||
      DEFAULT_SANDBOX_NETWORK;
    const dns = [...(config.sandboxDns ?? [])];
    const extraMounts = [...(config.sandboxUserMounts?.[userId] ?? [])];
    const memory = config.sandboxMemory ?? DEFAULT_SANDBOX_MEMORY;
    const cpus = config.sandboxCpus ?? DEFAULT_SANDBOX_CPUS;
    const pidsLimit = config.sandboxPidsLimit ?? DEFAULT_SANDBOX_PIDS_LIMIT;
    const diskLimitMb = config.sandboxDiskLimitMb ?? DEFAULT_SANDBOX_DISK_LIMIT_MB;
    const dockerBackend: SandboxDockerBackend =
      config.sandboxDockerBackend ?? DEFAULT_SANDBOX_DOCKER_BACKEND;
    const wslDistro = config.sandboxWslDistro?.trim() || DEFAULT_SANDBOX_WSL_DISTRO;
    const dockerHost =
      config.sandboxDockerHost?.trim() ||
      (dockerBackend === "wsl" ? DEFAULT_SANDBOX_WSL_DOCKER_HOST : undefined);
    const containerName = getSandboxContainerName(userId);

    const availableTools = Array.from(new Set([...baseTools, ...SANDBOX_MCP_TOOL_NAMES]));
    const mcpEnv = [
      { name: "SANDBOX_USER_ID", value: userId },
      { name: "SANDBOX_WORKSPACE_DIR", value: workspaceDir },
      { name: "SANDBOX_WORKSPACE_MODE", value: workspaceMode },
      { name: "SANDBOX_IMAGE", value: image },
      { name: "SANDBOX_NETWORK", value: network },
      { name: "SANDBOX_MEMORY", value: memory },
      { name: "SANDBOX_CPUS", value: cpus },
      { name: "SANDBOX_PIDS_LIMIT", value: String(pidsLimit) },
      { name: "SANDBOX_DISK_LIMIT_MB", value: String(diskLimitMb) },
      { name: "SANDBOX_DOCKER_BACKEND", value: dockerBackend },
      { name: "SANDBOX_WSL_DISTRO", value: wslDistro },
    ];
    if (dockerHost) {
      mcpEnv.push({ name: "SANDBOX_DOCKER_HOST", value: dockerHost });
    }
    if (dns.length > 0) {
      mcpEnv.push({ name: "SANDBOX_DNS", value: dns.join(",") });
    }
    if (extraMounts.length > 0) {
      mcpEnv.push({ name: "SANDBOX_EXTRA_MOUNTS", value: JSON.stringify(extraMounts) });
    }
    const mcpServers: AcpMcpServerSpec[] = [
      {
        name: SANDBOX_MCP_SERVER_NAME,
        command: process.execPath,
        args: [resolveSandboxMcpScriptPath()],
        env: mcpEnv,
      },
    ];

    return {
      role: "user",
      sandboxMode: "docker",
      sandbox: {
        containerName,
        workspaceDir,
        workspaceMode,
        image,
        network,
        dns,
        extraMounts,
        memory,
        cpus,
        pidsLimit,
        diskLimitMb,
        dockerBackend,
        wslDistro,
        dockerHost,
      },
      mcpServers,
      allowAll: false,
      allowAllTools: false,
      autoApprovePermissions: false,
      canManageModel: true,
      canViewAllUsers: false,
      canNukeChannel: true,
      restricted: true,
      disallowTempDir: true,
      noCustomInstructions: true,
      disableBuiltinMcps: true,
      disableMcpServers: [...(config.userDisabledMcps ?? DEFAULT_USER_DISABLED_MCPS)],
      availableTools,
      allowTools: [SANDBOX_MCP_SERVER_NAME],
      denyTools: [...(config.userDenyTools ?? DEFAULT_USER_DENY_TOOLS)],
      cwd: hostCwd,
    };
  }

  return {
    role: "user",
    sandboxMode: "none",
    mcpServers: [],
    allowAll: false,
    allowAllTools: false,
    autoApprovePermissions: false,
    canManageModel: true,
    canViewAllUsers: false,
    canNukeChannel: true,
    restricted: true,
    disallowTempDir: true,
    noCustomInstructions: true,
    disableBuiltinMcps: true,
    disableMcpServers: [...(config.userDisabledMcps ?? DEFAULT_USER_DISABLED_MCPS)],
    availableTools: baseTools,
    allowTools: [],
    denyTools: [...(config.userDenyTools ?? DEFAULT_USER_DENY_TOOLS)],
    cwd: path.join(sandboxRoot, safeUserDir),
  };
}

export function resolveCopilotCliInvocation(
  cliPath?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; prefixArgs: string[] } {
  const explicit = cliPath?.trim();
  if (explicit) {
    if (/\.(c|m)?js$/i.test(explicit)) {
      return { command: process.execPath, prefixArgs: [explicit] };
    }
    return { command: explicit, prefixArgs: [] };
  }

  if (platform === "win32" && env.APPDATA) {
    const npmLoader = path.join(
      env.APPDATA,
      "npm",
      "node_modules",
      "@github",
      "copilot",
      "npm-loader.js",
    );
    if (existsSync(npmLoader)) {
      return { command: process.execPath, prefixArgs: [npmLoader] };
    }
  }

  return { command: "copilot", prefixArgs: [] };
}

export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { copilotGithubToken?: string } = {},
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (key.toUpperCase() === "DISCORD_BOT_TOKEN") {
      continue;
    }
    sanitized[key] = value;
  }
  if (options.copilotGithubToken) {
    sanitized.COPILOT_GITHUB_TOKEN = options.copilotGithubToken;
  }
  return sanitized;
}
