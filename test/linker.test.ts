import { lstat, mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import assert from "node:assert/strict";

import { ConfigError } from "../src/config.js";
import { linkBaseInstructions, linkMode, validateBaseInstructions } from "../src/linker.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function makeWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "agents-sync-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function makeSkill(root: string, name: string): Promise<string> {
  const directory = join(root, name);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "SKILL.md"), `# ${name}\n`);
  return directory;
}

describe("linkMode", () => {
  it("links valid skills and warns about invalid sources", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "valid-skill");
    const destination = join(root, "output");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(destination);
    const result = await linkMode(
      "dev",
      [source, join(root, "missing-skill")],
      root,
      destination,
      ["codex", "claude"],
    );

    assert.equal(result.created.length, 2);
    assert.equal(result.created[0]?.name, "valid-skill");
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /directory does not exist/);
    assert.equal(
      await realpath(join(destination, ".codex", "skills", "valid-skill")),
      await realpath(source),
    );
    assert.equal(
      await realpath(join(destination, ".claude", "skills", "valid-skill")),
      await realpath(source),
    );
  });

  it("replaces an existing symlink", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "skill-a");
    const oldTarget = await makeSkill(root, "old-target");
    const destination = join(root, "output");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(destination, ".codex", "skills"), { recursive: true });
    await symlink(oldTarget, join(destination, ".codex", "skills", "skill-a"), "dir");

    const result = await linkMode("dev", [source], root, destination, ["codex"]);

    assert.equal(result.created[0]?.replaced, true);
    assert.equal(
      await realpath(join(destination, ".codex", "skills", "skill-a")),
      await realpath(source),
    );
  });

  it("silently skips an existing file or directory", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "skill-a");
    const destination = join(root, "output");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(destination);
    await mkdir(join(destination, ".codex", "skills"), { recursive: true });
    await writeFile(join(destination, ".codex", "skills", "skill-a"), "keep me\n");

    const result = await linkMode("dev", [source], root, destination, ["codex"]);

    assert.deepEqual(result.created, []);
    assert.deepEqual(result.warnings, []);
    assert.equal(
      await readFile(join(destination, ".codex", "skills", "skill-a"), "utf8"),
      "keep me\n",
    );
  });

  it("rejects duplicate link names within a mode", async () => {
    const root = await makeWorkspace();
    const first = await makeSkill(join(root, "one"), "same-name");
    const second = await makeSkill(join(root, "two"), "same-name");

    await assert.rejects(
      linkMode("dev", [first, second], root, join(root, "output"), ["codex"]),
      (error: unknown) => error instanceof ConfigError && /duplicate link name/.test(error.message),
    );
  });

  it("links base instruction files using platform destinations", async () => {
    const root = await makeWorkspace();
    const claudeInstruction = join(root, "CLAUDE.md");
    const agentsInstruction = join(root, "AGENTS.md");
    await writeFile(claudeInstruction, "claude\n");
    await writeFile(agentsInstruction, "agents\n");

    const result = await linkBaseInstructions(
      {
        claude: { PATH: claudeInstruction, NAME: "CLAUDE.md" },
        codex: { PATH: agentsInstruction, NAME: "AGENTS.md" },
        pi: { PATH: agentsInstruction, NAME: "pi-AGENTS.md" },
        agy: { PATH: agentsInstruction, NAME: "AGENTS.md" },
      },
      root,
      join(root, "output"),
      ["codex", "claude", "pi", "agy"],
    );

    assert.deepEqual(result.warnings, []);
    assert.equal(result.created.length, 4);
    assert.equal(await realpath(join(root, "output", ".claude", "CLAUDE.md")), await realpath(claudeInstruction));
    assert.equal(await realpath(join(root, "output", "AGENTS.md")), await realpath(agentsInstruction));
    assert.equal(await realpath(join(root, "output", "pi-AGENTS.md")), await realpath(agentsInstruction));
    assert.equal(await realpath(join(root, "output", ".agents", "AGENTS.md")), await realpath(agentsInstruction));
  });

  it("links pi and agy to separate skill directories and writes agy skills manifest", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "shared-skill");
    const destination = join(root, "output");
    await mkdir(destination);

    const result = await linkMode("dev", [source], root, destination, ["pi", "agy"]);

    assert.deepEqual(result.warnings, []);
    assert.equal(result.created.length, 2);
    assert.equal(result.manifests.length, 1);
    assert.equal(result.manifests[0]?.entryPath, ".gemini/skills");
    assert.equal(
      await realpath(join(destination, ".agents", "skills", "shared-skill")),
      await realpath(source),
    );
    assert.equal(
      await realpath(join(destination, ".gemini", "skills", "shared-skill")),
      await realpath(source),
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(destination, ".agents", "skills.json"), "utf8")),
      {
        entries: [{ path: ".gemini/skills" }],
      },
    );
  });

  it("merges existing .agents/skills.json and stays idempotent for equivalent paths", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "skill-a");
    const destination = join(root, "output");
    await mkdir(join(destination, ".agents"), { recursive: true });
    await writeFile(
      join(destination, ".agents", "skills.json"),
      JSON.stringify(
        {
          inherits: [{ path: "/shared/skills.json" }],
          entries: [{ path: "tools/skills", exclude: ["draft-.*"] }],
        },
        null,
        2,
      ),
    );

    const first = await linkMode("dev", [source], root, destination, ["agy"]);
    assert.deepEqual(first.warnings, []);
    assert.equal(first.manifests.length, 1);
    assert.deepEqual(
      JSON.parse(await readFile(join(destination, ".agents", "skills.json"), "utf8")),
      {
        inherits: [{ path: "/shared/skills.json" }],
        entries: [
          { path: "tools/skills", exclude: ["draft-.*"] },
          { path: ".gemini/skills" },
        ],
      },
    );

    // Equivalent relative path formatting should not add a duplicate entry.
    await writeFile(
      join(destination, ".agents", "skills.json"),
      JSON.stringify({
        entries: [{ path: "./.gemini/skills/", exclude: ["keep-me"] }],
      }),
    );
    const second = await linkMode("dev", [source], root, destination, ["agy"]);
    assert.deepEqual(second.warnings, []);
    assert.equal(second.manifests.length, 0);
    assert.deepEqual(
      JSON.parse(await readFile(join(destination, ".agents", "skills.json"), "utf8")),
      {
        entries: [{ path: "./.gemini/skills/", exclude: ["keep-me"] }],
      },
    );
  });

  it("warns and skips malformed .agents/skills.json without overwriting it", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "skill-a");
    const destination = join(root, "output");
    await mkdir(join(destination, ".agents"), { recursive: true });
    const manifestPath = join(destination, ".agents", "skills.json");
    await writeFile(manifestPath, "{ invalid json");

    const invalidJson = await linkMode("dev", [source], root, destination, ["agy"]);
    assert.equal(invalidJson.created.length, 1);
    assert.equal(invalidJson.manifests.length, 0);
    assert.equal(invalidJson.warnings.length, 1);
    assert.match(invalidJson.warnings[0] ?? "", /WARN: skipped skill manifest \.agents\/skills\.json/);
    assert.equal(await readFile(manifestPath, "utf8"), "{ invalid json");

    await writeFile(manifestPath, JSON.stringify({ entries: "not-an-array" }));
    const invalidEntries = await linkMode("dev", [source], root, destination, ["agy"]);
    assert.equal(invalidEntries.manifests.length, 0);
    assert.equal(invalidEntries.warnings.length, 1);
    assert.match(invalidEntries.warnings[0] ?? "", /invalid entries array/);
    assert.equal(await readFile(manifestPath, "utf8"), JSON.stringify({ entries: "not-an-array" }));
  });

  it("skips writing .agents/skills.json when no skills are configured", async () => {
    const root = await makeWorkspace();
    const destination = join(root, "output");
    await mkdir(destination);

    const result = await linkMode("dev", [], root, destination, ["agy"]);

    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.manifests, []);
    await assert.rejects(lstat(join(destination, ".agents", "skills.json")), { code: "ENOENT" });
  });

  it("replaces base instruction symlinks but warns for regular files", async () => {
    const root = await makeWorkspace();
    const source = join(root, "instruction.md");
    const oldSource = join(root, "old.md");
    await writeFile(source, "new\n");
    await writeFile(oldSource, "old\n");
    const cwd = join(root, "output");
    await mkdir(join(cwd, ".claude"), { recursive: true });
    await symlink(oldSource, join(cwd, ".claude", "CLAUDE.md"), "file");
    await writeFile(join(cwd, "AGENTS.md"), "keep\n");

    const result = await linkBaseInstructions(
      {
        claude: { PATH: source, NAME: "CLAUDE.md" },
        codex: { PATH: source, NAME: "AGENTS.md" },
      },
      root,
      cwd,
      ["claude", "codex"],
    );

    assert.equal(result.created.length, 1);
    assert.equal(result.created[0]?.replaced, true);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /destination exists and is not a symlink/);
    assert.equal(await realpath(join(cwd, ".claude", "CLAUDE.md")), await realpath(source));
    assert.equal(await readFile(join(cwd, "AGENTS.md"), "utf8"), "keep\n");
  });

  it("rejects missing paths and conflicting base instruction destinations before linking", async () => {
    const root = await makeWorkspace();
    const source = join(root, "instruction.md");
    await writeFile(source, "instruction\n");
    const cwd = join(root, "output");

    await assert.rejects(
      validateBaseInstructions(
        { claude: { PATH: join(root, "missing.md"), NAME: "CLAUDE.md" } },
        root,
        cwd,
        ["claude"],
      ),
      /PATH does not exist/,
    );

    await assert.rejects(
      validateBaseInstructions(
        {
          codex: { PATH: source, NAME: "AGENTS.md" },
          pi: { PATH: source, NAME: "AGENTS.md" },
        },
        root,
        cwd,
        ["codex", "pi"],
      ),
      /destinations conflict/,
    );

    assert.equal((await linkBaseInstructions({}, root, cwd, ["claude"])).created.length, 0);
    await assert.rejects(lstat(cwd), { code: "ENOENT" });
  });

  it("creates platform directories when every source is invalid", async () => {
    const root = await makeWorkspace();
    const destination = join(root, "output");
    const { mkdir, stat } = await import("node:fs/promises");
    await mkdir(destination);

    const result = await linkMode(
      "dev",
      [join(root, "missing-skill")],
      root,
      destination,
      ["codex", "claude", "pi"],
    );

    assert.equal(result.created.length, 0);
    assert.equal(result.warnings.length, 1);
    assert.equal((await stat(join(destination, ".codex", "skills"))).isDirectory(), true);
    assert.equal((await stat(join(destination, ".claude", "skills"))).isDirectory(), true);
    assert.equal((await stat(join(destination, ".agents", "skills"))).isDirectory(), true);
  });

  it("copies skill directories and dereferences nested symlinks", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "copy-skill");
    const externalNote = join(root, "shared-note.md");
    await writeFile(externalNote, "shared content\n");
    await mkdir(join(source, "references"), { recursive: true });
    await symlink(externalNote, join(source, "references", "note.md"), "file");
    const destination = join(root, "output");
    await mkdir(destination);

    const result = await linkMode("dev", [source], root, destination, ["codex"], "copy");

    assert.deepEqual(result.warnings, []);
    assert.equal(result.created.length, 1);
    assert.equal(result.created[0]?.replaced, false);

    const copiedDir = join(destination, ".codex", "skills", "copy-skill");
    assert.equal((await lstat(copiedDir)).isSymbolicLink(), false);
    assert.equal((await lstat(copiedDir)).isDirectory(), true);

    const copiedNote = join(copiedDir, "references", "note.md");
    assert.equal((await lstat(copiedNote)).isSymbolicLink(), false);
    assert.equal(await readFile(copiedNote, "utf8"), "shared content\n");

    // Mutating the source does not affect the copy.
    await writeFile(join(source, "SKILL.md"), "# mutated\n");
    assert.equal(await readFile(join(copiedDir, "SKILL.md"), "utf8"), "# copy-skill\n");
  });

  it("replaces existing symlinks and directories cleanly in copy mode", async () => {
    const root = await makeWorkspace();
    const source = await makeSkill(root, "skill-a");
    const destination = join(root, "output");
    const codexDest = join(destination, ".codex", "skills", "skill-a");
    const claudeDest = join(destination, ".claude", "skills", "skill-a");
    await mkdir(join(destination, ".codex", "skills"), { recursive: true });
    await mkdir(claudeDest, { recursive: true });

    // Existing symlink pointing directly to source, and an existing directory with a stale file.
    await symlink(source, codexDest, "dir");
    await writeFile(join(claudeDest, "SKILL.md"), "# stale\n");
    await writeFile(join(claudeDest, "stale.txt"), "remove me\n");

    const result = await linkMode("dev", [source], root, destination, ["codex", "claude"], "copy");

    assert.deepEqual(result.warnings, []);
    assert.equal(result.created.length, 2);
    assert.equal(result.created[0]?.replaced, true);
    assert.equal(result.created[1]?.replaced, true);

    assert.equal((await lstat(codexDest)).isSymbolicLink(), false);
    assert.equal(await readFile(join(codexDest, "SKILL.md"), "utf8"), "# skill-a\n");
    // Original source remains intact after replacing a symlink pointing to it.
    assert.equal(await readFile(join(source, "SKILL.md"), "utf8"), "# skill-a\n");

    assert.equal(await readFile(join(claudeDest, "SKILL.md"), "utf8"), "# skill-a\n");
    await assert.rejects(lstat(join(claudeDest, "stale.txt")), { code: "ENOENT" });
  });

  it("copies baseInstruction files and overwrites existing files and symlinks", async () => {
    const root = await makeWorkspace();
    const source = join(root, "instruction.md");
    const oldSource = join(root, "old.md");
    await writeFile(source, "fresh\n");
    await writeFile(oldSource, "old\n");
    const cwd = join(root, "output");
    await mkdir(join(cwd, ".claude"), { recursive: true });
    await symlink(oldSource, join(cwd, ".claude", "CLAUDE.md"), "file");
    await writeFile(join(cwd, "AGENTS.md"), "existing local\n");

    const result = await linkBaseInstructions(
      {
        claude: { PATH: source, NAME: "CLAUDE.md" },
        codex: { PATH: source, NAME: "AGENTS.md" },
      },
      root,
      cwd,
      ["claude", "codex"],
      "copy",
    );

    assert.deepEqual(result.warnings, []);
    assert.equal(result.created.length, 2);
    assert.equal(result.created[0]?.replaced, true);
    assert.equal(result.created[1]?.replaced, true);
    assert.equal((await lstat(join(cwd, ".claude", "CLAUDE.md"))).isSymbolicLink(), false);
    assert.equal(await readFile(join(cwd, ".claude", "CLAUDE.md"), "utf8"), "fresh\n");
    assert.equal((await lstat(join(cwd, "AGENTS.md"))).isSymbolicLink(), false);
    assert.equal(await readFile(join(cwd, "AGENTS.md"), "utf8"), "fresh\n");
  });

  it("skips overlapping source and destination paths in copy mode without deleting source", async () => {
    const root = await makeWorkspace();
    const project = join(root, "project");
    const inPlaceSkill = await makeSkill(join(project, ".codex", "skills"), "in-place");
    const parentSkill = await makeSkill(root, "parent-skill");
    const inPlaceInstruction = join(project, "AGENTS.md");
    await writeFile(inPlaceInstruction, "keep source\n");

    const sameDirResult = await linkMode("dev", [inPlaceSkill], root, project, ["codex"], "copy");
    assert.equal(sameDirResult.created.length, 0);
    assert.equal(sameDirResult.warnings.length, 1);
    assert.match(sameDirResult.warnings[0] ?? "", /same path/);
    assert.equal(await readFile(join(inPlaceSkill, "SKILL.md"), "utf8"), "# in-place\n");

    const nestedDirResult = await linkMode("dev", [parentSkill], root, parentSkill, ["codex"], "copy");
    assert.equal(nestedDirResult.created.length, 0);
    assert.equal(nestedDirResult.warnings.length, 1);
    assert.match(nestedDirResult.warnings[0] ?? "", /inside source directory/);
    assert.equal(await readFile(join(parentSkill, "SKILL.md"), "utf8"), "# parent-skill\n");

    const sameFileResult = await linkBaseInstructions(
      { codex: { PATH: inPlaceInstruction, NAME: "AGENTS.md" } },
      root,
      project,
      ["codex"],
      "copy",
    );
    assert.equal(sameFileResult.created.length, 0);
    assert.equal(sameFileResult.warnings.length, 1);
    assert.match(sameFileResult.warnings[0] ?? "", /same path/);
    assert.equal(await readFile(inPlaceInstruction, "utf8"), "keep source\n");
  });

  it("links skills and base instructions to global user paths without agy manifest", async () => {
    const root = await makeWorkspace();
    const home = join(root, "home");
    const source = await makeSkill(root, "global-skill");
    const claudeInstruction = join(root, "CLAUDE.md");
    const agentsInstruction = join(root, "AGENTS.md");
    await mkdir(home);
    await writeFile(claudeInstruction, "# claude\n");
    await writeFile(agentsInstruction, "# agents\n");

    const skillResult = await linkMode(
      "global",
      [source],
      root,
      home,
      ["codex", "claude", "pi", "agy"],
      "symlink",
      "global",
    );
    assert.deepEqual(skillResult.warnings, []);
    assert.equal(skillResult.created.length, 4);
    assert.deepEqual(skillResult.manifests, []);
    assert.equal(await realpath(join(home, ".codex", "skills", "global-skill")), await realpath(source));
    assert.equal(await realpath(join(home, ".claude", "skills", "global-skill")), await realpath(source));
    assert.equal(await realpath(join(home, ".agents", "skills", "global-skill")), await realpath(source));
    assert.equal(await realpath(join(home, ".gemini", "config", "skills", "global-skill")), await realpath(source));
    await assert.rejects(lstat(join(home, ".agents", "skills.json")), { code: "ENOENT" });

    const baseResult = await linkBaseInstructions(
      {
        codex: { PATH: agentsInstruction, NAME: "AGENTS.md" },
        claude: { PATH: claudeInstruction, NAME: "CLAUDE.md" },
        pi: { PATH: agentsInstruction, NAME: "AGENTS.md" },
        agy: { PATH: agentsInstruction, NAME: "AGENTS.md" },
      },
      root,
      home,
      ["codex", "claude", "pi", "agy"],
      "symlink",
      "global",
    );
    assert.deepEqual(baseResult.warnings, []);
    assert.equal(baseResult.created.length, 4);
    assert.equal(await realpath(join(home, ".codex", "AGENTS.md")), await realpath(agentsInstruction));
    assert.equal(await realpath(join(home, ".claude", "CLAUDE.md")), await realpath(claudeInstruction));
    assert.equal(await realpath(join(home, ".pi", "agent", "AGENTS.md")), await realpath(agentsInstruction));
    assert.equal(await realpath(join(home, ".gemini", "AGENTS.md")), await realpath(agentsInstruction));
  });
});
