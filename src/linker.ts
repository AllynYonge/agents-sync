import { randomUUID } from "node:crypto";
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, relative, resolve, sep } from "node:path";

import { ConfigError, resolveSourcePath } from "./config.js";
import {
  type Platform,
  resolvePlatformBaseInstructionFile,
  resolvePlatformDirectory,
  resolvePlatformSkillManifest,
  type Scope,
} from "./platform.js";
import type { BaseInstructionConfig } from "./types.js";

export type DeliveryMode = "symlink" | "copy";

export interface CreatedLink {
  name: string;
  destination: string;
  target: string;
  replaced: boolean;
}

export interface WrittenSkillManifest {
  destination: string;
  entryPath: string;
}

export interface LinkResult {
  created: CreatedLink[];
  manifests: WrittenSkillManifest[];
  warnings: string[];
}

export interface CreatedBaseInstructionLink {
  platform: Platform;
  name: string;
  destination: string;
  target: string;
  replaced: boolean;
}

export interface BaseInstructionLinkResult {
  created: CreatedBaseInstructionLink[];
  warnings: string[];
}

const BASE_INSTRUCTION_LINK_LABEL = "BASE";

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeManifestPath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

async function atomicWriteFile(destination: string, content: string): Promise<void> {
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const temporary = resolve(parent, `.${basename(destination)}.${process.pid}.${randomUUID()}.tmp`);

  try {
    await writeFile(temporary, content, "utf8");
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function ensureSkillManifest(
  destination: string,
  entryPath: string,
): Promise<boolean> {
  let existingRaw: string | undefined;
  try {
    existingRaw = await readFile(destination, "utf8");
  } catch (error) {
    if (!(isNodeError(error) && error.code === "ENOENT")) {
      throw error;
    }
  }

  let root: Record<string, unknown> = {};
  if (existingRaw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw) as unknown;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`cannot parse ${destination} (${detail})`);
    }
    if (!isRecord(parsed)) {
      throw new Error(`${destination} must contain a JSON object`);
    }
    root = parsed;
  }

  const existingEntries = root.entries;
  if (existingEntries !== undefined && !Array.isArray(existingEntries)) {
    throw new Error(`${destination} has an invalid entries array`);
  }

  const entries = existingEntries ?? [];
  const normalizedTarget = normalizeManifestPath(entryPath);
  const alreadyPresent = entries.some(
    (entry) =>
      isRecord(entry) &&
      typeof entry.path === "string" &&
      normalizeManifestPath(entry.path) === normalizedTarget,
  );
  if (alreadyPresent) {
    return false;
  }

  root.entries = [...entries, { path: entryPath }];
  await atomicWriteFile(destination, `${JSON.stringify(root, null, 2)}\n`);
  return true;
}

function sourceLabel(rawSource: string, resolvedSource: string | undefined): string {
  return resolvedSource ?? (rawSource.length > 0 ? rawSource : "<empty path>");
}

function getSourcePath(rawSource: string, configDirectory: string): string | undefined {
  if (rawSource.trim().length === 0) {
    return undefined;
  }

  return resolveSourcePath(rawSource, configDirectory);
}

function findDuplicateNames(mode: string, sources: string[], configDirectory: string): void {
  const names = new Map<string, string>();

  for (const rawSource of sources) {
    const resolvedSource = getSourcePath(rawSource, configDirectory);
    if (resolvedSource === undefined) {
      continue;
    }

    const name = basename(resolvedSource);
    const previousSource = names.get(name);
    if (previousSource !== undefined) {
      throw new ConfigError(
        `mode "${mode}" contains duplicate link name "${name}" for ${previousSource} and ${resolvedSource}`,
      );
    }

    names.set(name, resolvedSource);
  }
}

async function getSourceProblem(sourcePath: string): Promise<string | undefined> {
  let sourceStats: Awaited<ReturnType<typeof stat>>;

  try {
    sourceStats = await stat(sourcePath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "directory does not exist";
    }

    const detail = error instanceof Error ? error.message : String(error);
    return `cannot inspect source (${detail})`;
  }

  if (!sourceStats.isDirectory()) {
    return "source is not a directory";
  }

  try {
    const skillFileStats = await stat(resolve(sourcePath, "SKILL.md"));
    if (!skillFileStats.isFile()) {
      return "SKILL.md is not a file";
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "missing SKILL.md";
    }

    const detail = error instanceof Error ? error.message : String(error);
    return `cannot inspect SKILL.md (${detail})`;
  }

  return undefined;
}

async function getDestinationKind(destination: string): Promise<"missing" | "symlink" | "other"> {
  try {
    const destinationStats = await lstat(destination);
    return destinationStats.isSymbolicLink() ? "symlink" : "other";
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "missing";
    }

    throw error;
  }
}

async function ensurePlatformDirectory(
  cwd: string,
  platform: Platform,
  scope: Scope = "project",
): Promise<{ directory?: string; warning?: string }> {
  const directory = resolvePlatformDirectory(cwd, platform, scope);

  try {
    await mkdir(directory, { recursive: true });
    return { directory };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      warning: `WARN: skipped platform ${platform} - cannot create ${directory} (${detail})`,
    };
  }
}

function normalizeForCompare(pathValue: string): string {
  return process.platform === "win32" || process.platform === "darwin"
    ? pathValue.toLowerCase()
    : pathValue;
}

function comparePaths(first: string, second: string): boolean {
  return normalizeForCompare(first) === normalizeForCompare(second);
}

function isNestedPath(parent: string, child: string): boolean {
  const normalizedParent = normalizeForCompare(parent);
  const normalizedChild = normalizeForCompare(child);
  const prefix = normalizedParent.endsWith(sep) ? normalizedParent : `${normalizedParent}${sep}`;
  return normalizedChild.startsWith(prefix);
}

async function getCopyOverlapProblem(
  source: string,
  destination: string,
  destinationKind: "missing" | "symlink" | "other",
  kind: "file" | "dir",
): Promise<string | undefined> {
  const realSource = await realpath(source);

  if (destinationKind === "other") {
    const realDestination = await realpath(destination);
    if (comparePaths(realSource, realDestination)) {
      return "source and destination are the same path";
    }
    if (kind === "dir" && isNestedPath(realDestination, realSource)) {
      return "source is inside destination directory";
    }
  }

  if (kind === "dir") {
    try {
      const realParent = await realpath(dirname(destination));
      const resolvedDestination = resolve(realParent, basename(destination));
      if (isNestedPath(realSource, resolvedDestination)) {
        return "destination is inside source directory";
      }
    } catch (error) {
      if (!(isNodeError(error) && error.code === "ENOENT")) {
        throw error;
      }
    }
  }

  return undefined;
}

async function copyReplace(
  source: string,
  destination: string,
  kind: "file" | "dir",
  existingKind: "missing" | "symlink" | "other",
): Promise<void> {
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const base = basename(destination);
  const temporary = resolve(parent, `.${base}.${process.pid}.${randomUUID()}.tmp`);

  try {
    if (kind === "file") {
      await copyFile(source, temporary);
    } else {
      await cp(source, temporary, { recursive: true, dereference: true });
    }
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }

  if (existingKind === "missing") {
    try {
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
    return;
  }

  const backup = resolve(parent, `.${base}.${process.pid}.${randomUUID()}.bak`);
  try {
    await rename(destination, backup);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }

  try {
    await rename(temporary, destination);
  } catch (error) {
    await rename(backup, destination).catch(() => {});
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }

  await rm(backup, { recursive: true, force: true });
}

export async function validateBaseInstructions(
  baseInstructions: BaseInstructionConfig,
  configDirectory: string,
  cwd: string,
  platforms: readonly Platform[],
  scope: Scope = "project",
): Promise<void> {
  const selectedEntries: Array<{ platform: Platform; destination: string; target: string }> = [];

  for (const platform of platforms) {
    const entry = baseInstructions[platform];
    if (entry === undefined) {
      continue;
    }

    const target = resolveSourcePath(entry.PATH, configDirectory);
    let targetStats: Awaited<ReturnType<typeof stat>>;

    try {
      targetStats = await stat(target);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        throw new ConfigError(`baseInstruction "${platform}" PATH does not exist: ${target}`);
      }

      const detail = error instanceof Error ? error.message : String(error);
      throw new ConfigError(`cannot inspect baseInstruction "${platform}" PATH (${detail})`);
    }

    if (!targetStats.isFile()) {
      throw new ConfigError(`baseInstruction "${platform}" PATH is not a file: ${target}`);
    }

    selectedEntries.push({
      platform,
      target,
      destination: resolvePlatformBaseInstructionFile(cwd, platform, entry.NAME, scope),
    });
  }

  for (let index = 0; index < selectedEntries.length; index += 1) {
    const entry = selectedEntries[index] as { platform: Platform; destination: string };

    for (let later = index + 1; later < selectedEntries.length; later += 1) {
      const other = selectedEntries[later] as { platform: Platform; destination: string };
      if (comparePaths(entry.destination, other.destination)) {
        throw new ConfigError(
          `baseInstruction destinations conflict: ${entry.platform} and ${other.platform} both resolve to ${other.destination}`,
        );
      }
    }
  }
}

export async function linkBaseInstructions(
  baseInstructions: BaseInstructionConfig,
  configDirectory: string,
  cwd: string,
  platforms: readonly Platform[],
  delivery: DeliveryMode = "symlink",
  scope: Scope = "project",
): Promise<BaseInstructionLinkResult> {
  await validateBaseInstructions(baseInstructions, configDirectory, cwd, platforms, scope);

  const result: BaseInstructionLinkResult = { created: [], warnings: [] };
  const linkType: "file" = "file";

  for (const platform of platforms) {
    const entry = baseInstructions[platform];
    if (entry === undefined) {
      continue;
    }

    const destination = resolvePlatformBaseInstructionFile(cwd, platform, entry.NAME, scope);
    const destinationKind = await getDestinationKind(destination);
    const target = resolveSourcePath(entry.PATH, configDirectory);

    if (delivery === "copy") {
      const overlapProblem = await getCopyOverlapProblem(target, destination, destinationKind, "file");
      if (overlapProblem !== undefined) {
        result.warnings.push(
          `WARN: skipped ${BASE_INSTRUCTION_LINK_LABEL} ${entry.NAME} - ${overlapProblem}`,
        );
        continue;
      }

      const replaced = destinationKind !== "missing";
      try {
        await copyReplace(target, destination, "file", destinationKind);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        result.warnings.push(
          `WARN: skipped ${BASE_INSTRUCTION_LINK_LABEL} ${entry.NAME} - ${detail}`,
        );
        continue;
      }

      result.created.push({
        platform,
        name: entry.NAME,
        destination,
        target,
        replaced,
      });
      continue;
    }

    if (destinationKind === "other") {
      result.warnings.push(
        `WARN: skipped ${BASE_INSTRUCTION_LINK_LABEL} ${entry.NAME} - destination exists and is not a symlink`,
      );
      continue;
    }

    const replaced = destinationKind === "symlink";
    if (replaced) {
      await unlink(destination);
    }

    await mkdir(dirname(destination), { recursive: true });
    try {
      await symlink(target, destination, linkType);
    } catch (error) {
      if (replaced) {
        throw error;
      }

      const detail = error instanceof Error ? error.message : String(error);
      result.warnings.push(
        `WARN: skipped ${BASE_INSTRUCTION_LINK_LABEL} ${entry.NAME} - ${detail}`,
      );
      continue;
    }

    result.created.push({
      platform,
      name: entry.NAME,
      destination,
      target,
      replaced,
    });
  }

  return result;
}

export async function linkMode(
  mode: string,
  sources: string[],
  configDirectory: string,
  cwd: string = process.cwd(),
  platforms: readonly Platform[] = ["codex"],
  delivery: DeliveryMode = "symlink",
  scope: Scope = "project",
): Promise<LinkResult> {
  findDuplicateNames(mode, sources, configDirectory);

  const result: LinkResult = { created: [], manifests: [], warnings: [] };
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const platformDirectories: string[] = [];
  const ensuredPlatforms: Platform[] = [];
  const seenDirectories: string[] = [];

  for (const platform of platforms) {
    const directory = resolvePlatformDirectory(cwd, platform, scope);
    if (seenDirectories.some((seen) => comparePaths(seen, directory))) {
      continue;
    }
    seenDirectories.push(directory);

    const ensured = await ensurePlatformDirectory(cwd, platform, scope);
    if (ensured.warning !== undefined) {
      result.warnings.push(ensured.warning);
    }
    if (ensured.directory !== undefined) {
      platformDirectories.push(ensured.directory);
      ensuredPlatforms.push(platform);
    }
  }

  const validSources: Array<{ name: string; target: string }> = [];

  for (const rawSource of sources) {
    const resolvedSource = getSourcePath(rawSource, configDirectory);
    const problem = resolvedSource === undefined
      ? "source path is empty"
      : await getSourceProblem(resolvedSource);

    if (problem !== undefined) {
      result.warnings.push(
        `WARN: skipped ${sourceLabel(rawSource, resolvedSource)} - ${problem}`,
      );
      continue;
    }

    validSources.push({ name: basename(resolvedSource as string), target: resolvedSource as string });
  }

  for (const directory of platformDirectories) {
    for (const source of validSources) {
      const destination = resolve(directory, source.name);
      const destinationKind = await getDestinationKind(destination);

      if (delivery === "copy") {
        const overlapProblem = await getCopyOverlapProblem(
          source.target,
          destination,
          destinationKind,
          "dir",
        );
        if (overlapProblem !== undefined) {
          result.warnings.push(`WARN: skipped ${source.target} - ${overlapProblem}`);
          continue;
        }

        const replaced = destinationKind !== "missing";
        try {
          await copyReplace(source.target, destination, "dir", destinationKind);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          result.warnings.push(`WARN: skipped ${source.target} - ${detail}`);
          continue;
        }
        result.created.push({ name: source.name, destination, target: source.target, replaced });
        continue;
      }

      if (destinationKind === "other") {
        continue;
      }

      const replaced = destinationKind === "symlink";
      if (replaced) {
        await unlink(destination);
      }

      await symlink(source.target, destination, linkType);
      result.created.push({ name: source.name, destination, target: source.target, replaced });
    }
  }

  if (sources.length > 0) {
    for (const platform of ensuredPlatforms) {
      const manifest = resolvePlatformSkillManifest(cwd, platform, scope);
      if (manifest === undefined) {
        continue;
      }

      try {
        const updated = await ensureSkillManifest(manifest.destination, manifest.entryPath);
        if (updated) {
          result.manifests.push(manifest);
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const label = relative(cwd, manifest.destination) || manifest.destination;
        result.warnings.push(`WARN: skipped skill manifest ${label} - ${detail}`);
      }
    }
  }

  return result;
}
