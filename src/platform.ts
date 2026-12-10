import { resolve } from "node:path";

export type Scope = "project" | "global";

export type Platform = "codex" | "claude" | "pi" | "agy";

export const PLATFORMS: readonly Platform[] = ["codex", "claude", "pi", "agy"];

export interface PlatformSkillManifest {
  file: string;
  entryPath: string;
}

export interface PlatformLayout {
  skillsDir: string;
  mcpFile: string;
  baseInstructionDir: string;
  skillManifest?: PlatformSkillManifest;
}

export const PLATFORM_LAYOUTS: Record<Scope, Record<Platform, PlatformLayout>> = {
  project: {
    codex: {
      skillsDir: ".codex/skills",
      mcpFile: ".codex/config.toml",
      baseInstructionDir: "",
    },
    claude: {
      skillsDir: ".claude/skills",
      mcpFile: ".mcp.json",
      baseInstructionDir: ".claude",
    },
    pi: {
      skillsDir: ".agents/skills",
      mcpFile: ".pi/mcp.json",
      baseInstructionDir: "",
    },
    agy: {
      skillsDir: ".gemini/skills",
      mcpFile: ".agents/mcp_config.json",
      baseInstructionDir: ".agents",
      skillManifest: {
        file: ".agents/skills.json",
        entryPath: ".gemini/skills",
      },
    },
  },
  global: {
    codex: {
      skillsDir: ".codex/skills",
      mcpFile: ".codex/config.toml",
      baseInstructionDir: ".codex",
    },
    claude: {
      skillsDir: ".claude/skills",
      mcpFile: ".claude.json",
      baseInstructionDir: ".claude",
    },
    pi: {
      skillsDir: ".agents/skills",
      mcpFile: ".pi/agent/mcp.json",
      baseInstructionDir: ".pi/agent",
    },
    agy: {
      skillsDir: ".gemini/config/skills",
      mcpFile: ".gemini/config/mcp_config.json",
      baseInstructionDir: ".gemini",
    },
  },
};

export function isPlatform(value: string): value is Platform {
  return PLATFORMS.includes(value as Platform);
}

export function resolvePlatformDirectory(
  root: string,
  platform: Platform,
  scope: Scope = "project",
): string {
  return resolve(root, PLATFORM_LAYOUTS[scope][platform].skillsDir);
}

export function resolvePlatformMcpFile(
  root: string,
  platform: Platform,
  scope: Scope = "project",
): string {
  return resolve(root, PLATFORM_LAYOUTS[scope][platform].mcpFile);
}

export function resolvePlatformSkillManifest(
  root: string,
  platform: Platform,
  scope: Scope = "project",
): { destination: string; entryPath: string } | undefined {
  const manifest = PLATFORM_LAYOUTS[scope][platform].skillManifest;
  if (manifest === undefined) {
    return undefined;
  }

  return {
    destination: resolve(root, manifest.file),
    entryPath: manifest.entryPath,
  };
}

export function resolvePlatformBaseInstructionFile(
  root: string,
  platform: Platform,
  name: string,
  scope: Scope = "project",
): string {
  const directory = PLATFORM_LAYOUTS[scope][platform].baseInstructionDir;
  return directory.length === 0
    ? resolve(root, name)
    : resolve(root, directory, name);
}
