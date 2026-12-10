#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import { expandHome, loadConfig, resolveSourcePath } from "./config.js";
import {
  type DeliveryMode,
  linkBaseInstructions,
  linkMode,
  validateBaseInstructions,
} from "./linker.js";
import { writeMcpServers } from "./mcp.js";
import { isPlatform, PLATFORMS, type Platform, type Scope } from "./platform.js";
import type { ModeConfig } from "./types.js";

const HELP = `Usage:
  agents-sync list [--config <path>]
  agents-sync link <mode...> [--platform <codex|claude|pi|agy>] [--path <dir> | --global] [--copy] [--config <path>]
`;

export async function run(
  argv: string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
  stdout: NodeJS.WritableStream = process.stdout,
  stderr: NodeJS.WritableStream = process.stderr,
  homeDirectory: string = homedir(),
): Promise<number> {
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        config: { type: "string", short: "c" },
        copy: { type: "boolean" },
        global: { type: "boolean" },
        path: { type: "string" },
        platform: { type: "string", short: "p", multiple: true },
      },
      allowPositionals: true,
      strict: true,
    });
    const configPath = typeof parsed.values.config === "string"
      ? parsed.values.config
      : undefined;
    const copy = parsed.values.copy === true;
    const global = parsed.values.global === true;
    const platformValues = parsed.values.platform;
    if (platformValues !== undefined && platformValues.length !== 1) {
      throw new CliUsageError("link accepts at most one --platform value");
    }
    const platformValue = platformValues?.[0];
    const pathValue = typeof parsed.values.path === "string"
      ? parsed.values.path
      : undefined;

    if (parsed.positionals.length === 0) {
      if (platformValue !== undefined) {
        throw new CliUsageError("--platform requires the link command");
      }
      if (pathValue !== undefined) {
        throw new CliUsageError("--path requires the link command");
      }
      if (global) {
        throw new CliUsageError("--global requires the link command");
      }
      if (copy) {
        throw new CliUsageError("--copy requires the link command");
      }
      stdout.write(HELP);
      return 0;
    }

    const [command, ...positionals] = parsed.positionals;

    if (command === "list" && platformValue !== undefined) {
      throw new CliUsageError("list does not accept --platform");
    }

    if (command === "list" && pathValue !== undefined) {
      throw new CliUsageError("list does not accept --path");
    }

    if (command === "list" && global) {
      throw new CliUsageError("list does not accept --global");
    }

    if (command === "list" && copy) {
      throw new CliUsageError("list does not accept --copy");
    }

    const loaded = await loadConfig(configPath, cwd, homeDirectory);

    if (command === "list") {
      if (positionals.length > 0) {
        throw new CliUsageError("list does not accept positional arguments");
      }

      writeModeList(loaded.config.modes, stdout);
      return 0;
    }

    if (command === "link") {
      if (positionals.length === 0) {
        throw new CliUsageError("link requires at least one mode");
      }

      for (const mode of positionals) {
        if (!Object.hasOwn(loaded.config.modes, mode)) {
          throw new CliUsageError(`unknown mode: ${mode}`);
        }
      }

      if (platformValue !== undefined && !isPlatform(platformValue)) {
        throw new CliUsageError(
          `invalid platform "${platformValue}"; expected codex, claude, pi, or agy`,
        );
      }

      if (global && pathValue !== undefined) {
        throw new CliUsageError("--global cannot be combined with --path");
      }

      const platforms: readonly Platform[] = platformValue === undefined
        ? PLATFORMS
        : [platformValue];
      const delivery: DeliveryMode = copy ? "copy" : "symlink";
      const scope: Scope = global ? "global" : "project";
      const targetDirectory = global
        ? await resolveDirectory(resolve(homeDirectory), "home directory")
        : await resolveTargetDirectory(pathValue, cwd, homeDirectory);

      if (scope === "project" && await isSamePath(targetDirectory, resolve(homeDirectory))) {
        throw new CliUsageError(
          "target directory is the home directory; use --global for user-level configuration",
        );
      }

      const modeConfig = mergeModeConfigs(
        positionals,
        loaded.config.modes,
        loaded.configDirectory,
      );
      await validateBaseInstructions(
        modeConfig.baseInstruction,
        loaded.configDirectory,
        targetDirectory,
        platforms,
        scope,
      );
      const linkResult = await linkMode(
        positionals.join(", "),
        modeConfig.skills,
        loaded.configDirectory,
        targetDirectory,
        platforms,
        delivery,
        scope,
      );
      const mcpResult = await writeMcpServers(modeConfig.mcpServers, targetDirectory, platforms, scope);
      const baseResult = await linkBaseInstructions(
        modeConfig.baseInstruction,
        loaded.configDirectory,
        targetDirectory,
        platforms,
        delivery,
        scope,
      );
      for (const warning of [...linkResult.warnings, ...mcpResult.warnings, ...baseResult.warnings]) {
        stderr.write(`${warning}\n`);
      }
      const skillPrefix = delivery === "copy" ? "COPY" : "LINK";
      const basePrefix = delivery === "copy" ? "BASE (copy)" : "BASE";
      const arrow = delivery === "copy" ? "<-" : "->";
      for (const link of linkResult.created) {
        const suffix = link.replaced ? " (replaced)" : "";
        const destination = formatDestination(targetDirectory, link.destination, scope);
        stdout.write(`${skillPrefix}: ${destination} ${arrow} ${link.target}${suffix}\n`);
      }
      for (const manifest of linkResult.manifests) {
        const destination = formatDestination(targetDirectory, manifest.destination, scope);
        stdout.write(`MANIFEST: ${destination} -> ${manifest.entryPath}\n`);
      }
      for (const server of mcpResult.written) {
        const destination = formatDestination(targetDirectory, server.destination, scope);
        stdout.write(`MCP: ${server.name} -> ${destination}\n`);
      }
      for (const instruction of baseResult.created) {
        const suffix = instruction.replaced ? " (replaced)" : "";
        const destination = formatDestination(targetDirectory, instruction.destination, scope);
        stdout.write(`${basePrefix}: ${destination} ${arrow} ${instruction.target}${suffix}\n`);
      }
      return 0;
    }

    throw new CliUsageError(`unknown command: ${command}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`ERROR: ${message}\n`);
    return 1;
  }
}

function formatDestination(targetDirectory: string, destination: string, scope: Scope): string {
  const rel = relative(targetDirectory, destination);
  if (scope === "global") {
    const normalized = rel.replaceAll("\\", "/");
    return normalized.length === 0 ? "~" : `~/${normalized}`;
  }
  return rel || ".";
}

async function canonicalizePath(pathValue: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(pathValue);
  } catch {
    resolved = resolve(pathValue);
  }
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

async function isSamePath(first: string, second: string): Promise<boolean> {
  return (await canonicalizePath(first)) === (await canonicalizePath(second));
}

async function resolveDirectory(candidate: string, label: string): Promise<string> {
  let candidateStats: Awaited<ReturnType<typeof stat>>;

  try {
    candidateStats = await stat(candidate);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new CliUsageError(`${label} does not exist: ${candidate}`);
    }

    const detail = error instanceof Error ? error.message : String(error);
    throw new CliUsageError(`cannot inspect ${label} ${candidate} (${detail})`);
  }

  if (!candidateStats.isDirectory()) {
    throw new CliUsageError(`${label} is not a directory: ${candidate}`);
  }

  return candidate;
}

async function resolveTargetDirectory(
  pathValue: string | undefined,
  cwd: string,
  homeDirectory: string = homedir(),
): Promise<string> {
  if (pathValue === undefined) {
    return cwd;
  }

  if (pathValue.trim().length === 0) {
    throw new CliUsageError("--path requires a non-empty directory");
  }

  const candidate = resolve(cwd, expandHome(pathValue, homeDirectory));
  return resolveDirectory(candidate, "--path");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function mergeModeConfigs(
  modeNames: string[],
  modes: Record<string, ModeConfig>,
  configDirectory: string,
): ModeConfig {
  const skillsByName = new Map<string, string>();
  const invalidSkills: string[] = [];
  const mcpServers: Record<string, unknown> = {};
  const baseInstruction: ModeConfig["baseInstruction"] = {};

  for (const modeName of modeNames) {
    const mode = modes[modeName] as ModeConfig;
    for (const source of mode.skills) {
      if (source.trim().length === 0) {
        invalidSkills.push(source);
        continue;
      }

      const name = basename(resolveSourcePath(source, configDirectory));
      skillsByName.delete(name);
      skillsByName.set(name, source);
    }

    for (const [name, server] of Object.entries(mode.mcpServers)) {
      delete mcpServers[name];
      mcpServers[name] = server;
    }

    Object.assign(baseInstruction, mode.baseInstruction);
  }

  return {
    skills: [...skillsByName.values(), ...invalidSkills],
    mcpServers,
    baseInstruction,
  };
}

function writeModeList(
  modes: Record<string, ModeConfig>,
  stdout: NodeJS.WritableStream,
): void {
  const entries = Object.entries(modes);
  const width = entries.reduce((longest, [mode]) => Math.max(longest, mode.length), 0);

  for (const [mode, config] of entries) {
    const skillNoun = config.skills.length === 1 ? "skill" : "skills";
    const mcpCount = Object.keys(config.mcpServers).length;
    const mcpNoun = mcpCount === 1 ? "MCP" : "MCPs";
    const baseCount = Object.keys(config.baseInstruction).length;
    const baseNoun = baseCount === 1 ? "baseInstruction" : "baseInstructions";
    const baseSuffix = baseCount === 0 ? "" : `  ${baseCount} ${baseNoun}`;
    stdout.write(
      `${mode.padEnd(width)}  ${config.skills.length} ${skillNoun}  ${mcpCount} ${mcpNoun}${baseSuffix}\n`,
    );
  }
}

class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

if (isMainModule()) {
  const exitCode = await run();
  process.exitCode = exitCode;
}

function isMainModule(): boolean {
  if (process.argv[1] === undefined) {
    return false;
  }

  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
