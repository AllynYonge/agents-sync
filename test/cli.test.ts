import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, it } from "node:test";

import { run } from "../src/cli.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

class CaptureStream extends Writable {
  readonly chunks: string[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString() : chunk);
    callback();
  }

  text(): string {
    return this.chunks.join("");
  }
}

async function makeFixture(): Promise<{
  root: string;
  cwd: string;
  source: string;
  configPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "agents-sync-cli-test-"));
  temporaryDirectories.push(root);
  const cwd = join(root, "workspace");
  const source = join(root, "browser");
  const configPath = join(root, "linker.config.json");
  await mkdir(cwd);
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "# browser\n");
  await writeFile(configPath, JSON.stringify({ modes: { dev: { skills: [source] } } }));
  return { root, cwd, source, configPath };
}

describe("CLI platform handling", () => {
  it("lists both SKILL and MCP counts", async () => {
    const fixture = await makeFixture();
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();

    const exitCode = await run(
      ["list", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      new CaptureStream(),
    );

    assert.equal(exitCode, 0);
    assert.equal(stdout.text(), "dev  1 skill  1 MCP\n");
  });

  it("links all platforms when --platform is omitted", async () => {
    const fixture = await makeFixture();
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.equal(
      await realpath(join(fixture.cwd, ".codex", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.equal(
      await realpath(join(fixture.cwd, ".claude", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.equal(
      await realpath(join(fixture.cwd, ".agents", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.equal(
      await realpath(join(fixture.cwd, ".gemini", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(fixture.cwd, ".agents", "skills.json"), "utf8")),
      {
        entries: [{ path: ".gemini/skills" }],
      },
    );
    assert.match(stdout.text(), /LINK: \.codex\/skills\/browser/);
    assert.match(stdout.text(), /LINK: \.claude\/skills\/browser/);
    assert.match(stdout.text(), /LINK: \.agents\/skills\/browser/);
    assert.match(stdout.text(), /LINK: \.gemini\/skills\/browser/);
    assert.match(stdout.text(), /MANIFEST: \.agents\/skills\.json -> \.gemini\/skills/);
    assert.doesNotMatch(stdout.text(), /\(replaced\)/);
  });

  it("links skills, MCP config, and base instruction for --platform agy", async () => {
    const fixture = await makeFixture();
    const agyInstruction = join(fixture.root, "AGENTS.md");
    await writeFile(agyInstruction, "# agy instruction\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            mcpServers: {
              context7: {
                type: "remote",
                url: "https://mcp.context7.com/mcp",
                headers: { Authorization: "Bearer TOKEN" },
              },
            },
            baseInstruction: {
              agy: { PATH: agyInstruction, NAME: "AGENTS.md" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "agy", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.match(stdout.text(), /LINK: \.gemini\/skills\/browser/);
    assert.match(stdout.text(), /MANIFEST: \.agents\/skills\.json -> \.gemini\/skills/);
    assert.match(stdout.text(), /MCP: context7 -> \.agents\/mcp_config\.json/);
    assert.match(stdout.text(), /BASE: \.agents\/AGENTS\.md -> .*AGENTS\.md/);
    assert.equal(
      await realpath(join(fixture.cwd, ".gemini", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(fixture.cwd, ".agents", "skills.json"), "utf8")),
      {
        entries: [{ path: ".gemini/skills" }],
      },
    );
    await assert.rejects(lstat(join(fixture.cwd, ".agents", "skills")), { code: "ENOENT" });
    assert.equal(
      await realpath(join(fixture.cwd, ".agents", "AGENTS.md")),
      await realpath(agyInstruction),
    );
    const mcp = JSON.parse(
      await readFile(join(fixture.cwd, ".agents", "mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    assert.deepEqual(mcp, {
      mcpServers: {
        context7: {
          serverUrl: "https://mcp.context7.com/mcp",
          headers: { Authorization: "Bearer TOKEN" },
        },
      },
    });
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".claude")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".mcp.json")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".pi")), { code: "ENOENT" });
  });

  it("links only the selected platform", async () => {
    const fixture = await makeFixture();
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "codex", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.equal(
      await realpath(join(fixture.cwd, ".codex", "skills", "browser")),
      await realpath(fixture.source),
    );
    await assert.rejects(lstat(join(fixture.cwd, ".claude")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".agents")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".gemini")), { code: "ENOENT" });
  });

  it("merges multiple modes from left to right before validation", async () => {
    const fixture = await makeFixture();
    const devBrowser = join(fixture.root, "dev", "browser");
    const researchBrowser = join(fixture.root, "research", "browser");
    const sharedSkill = join(fixture.root, "shared-skill");
    await mkdir(devBrowser, { recursive: true });
    await mkdir(researchBrowser, { recursive: true });
    await mkdir(sharedSkill, { recursive: true });
    await writeFile(join(devBrowser, "SKILL.md"), "# dev browser\n");
    await writeFile(join(researchBrowser, "SKILL.md"), "# research browser\n");
    await writeFile(join(sharedSkill, "SKILL.md"), "# shared skill\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [devBrowser, sharedSkill],
            mcpServers: { context7: { type: "local" } },
          },
          research: {
            skills: [researchBrowser, sharedSkill],
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "research", "--platform", "codex", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.equal(
      await realpath(join(fixture.cwd, ".codex", "skills", "browser")),
      await realpath(researchBrowser),
    );
    assert.equal(
      await realpath(join(fixture.cwd, ".codex", "skills", "shared-skill")),
      await realpath(sharedSkill),
    );
    assert.equal((stdout.text().match(/LINK:/g) ?? []).length, 2);
    assert.equal((stdout.text().match(/MCP: context7/g) ?? []).length, 1);
    assert.match(
      await readFile(join(fixture.cwd, ".codex", "config.toml"), "utf8"),
      /url = "https:\/\/mcp\.context7\.com\/mcp"/,
    );
  });

  it("lists baseInstruction counts", async () => {
    const fixture = await makeFixture();
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            baseInstruction: {
              claude: { PATH: fixture.root, NAME: "CLAUDE.md" },
              codex: { PATH: fixture.root, NAME: "AGENTS.md" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();

    const exitCode = await run(
      ["list", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      new CaptureStream(),
    );

    assert.equal(exitCode, 0);
    assert.equal(stdout.text(), "dev  0 skills  0 MCPs  2 baseInstructions\n");
  });

  it("links base instructions for the selected platform", async () => {
    const fixture = await makeFixture();
    const claudeInstruction = join(fixture.root, "CLAUDE.md");
    await writeFile(claudeInstruction, "claude instruction\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            baseInstruction: {
              claude: { PATH: claudeInstruction, NAME: "CLAUDE.md" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "claude", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.match(stdout.text(), /BASE: \.claude\/CLAUDE\.md -> .*CLAUDE\.md/);
    assert.equal(
      await realpath(join(fixture.cwd, ".claude", "CLAUDE.md")),
      await realpath(claudeInstruction),
    );
  });

  it("merges base instructions by platform from left to right", async () => {
    const fixture = await makeFixture();
    const firstInstruction = join(fixture.root, "first.md");
    const secondInstruction = join(fixture.root, "second.md");
    await writeFile(firstInstruction, "first\n");
    await writeFile(secondInstruction, "second\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          first: {
            baseInstruction: {
              claude: { PATH: firstInstruction, NAME: "CLAUDE.md" },
            },
          },
          second: {
            baseInstruction: {
              claude: { PATH: secondInstruction, NAME: "CLAUDE.md" },
            },
          },
        },
      }),
    );

    const exitCode = await run(
      ["link", "first", "second", "--platform", "claude", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      new CaptureStream(),
    );

    assert.equal(exitCode, 0);
    assert.equal(
      await realpath(join(fixture.cwd, ".claude", "CLAUDE.md")),
      await realpath(secondInstruction),
    );
  });

  it("makes no changes when a base instruction fails preflight", async () => {
    const fixture = await makeFixture();
    const instruction = join(fixture.root, "CLAUDE.md");
    await writeFile(instruction, "instruction\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            mcpServers: { context7: { type: "remote", url: "https://mcp.context7.com/mcp" } },
            baseInstruction: {
              claude: { PATH: join(fixture.root, "missing.md"), NAME: "CLAUDE.md" },
            },
          },
        },
      }),
    );
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /PATH does not exist/);
    await assert.rejects(lstat(join(fixture.cwd, ".claude")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".mcp.json")), { code: "ENOENT" });
  });

  it("warns when a base instruction destination is a regular file", async () => {
    const fixture = await makeFixture();
    const instruction = join(fixture.root, "CLAUDE.md");
    await writeFile(instruction, "instruction\n");
    await mkdir(join(fixture.cwd, ".claude"), { recursive: true });
    await writeFile(join(fixture.cwd, ".claude", "CLAUDE.md"), "keep\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            baseInstruction: { claude: { PATH: instruction, NAME: "CLAUDE.md" } },
          },
        },
      }),
    );
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "claude", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stdout.text(), "");
    assert.match(stderr.text(), /WARN: skipped BASE CLAUDE\.md/);
    assert.equal(await readFile(join(fixture.cwd, ".claude", "CLAUDE.md"), "utf8"), "keep\n");
  });

  it("does not make changes when any requested mode is unknown", async () => {
    const fixture = await makeFixture();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "missing", "--platform", "codex", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /unknown mode: missing/);
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });
  });

  it("writes MCP configuration only for the selected platform", async () => {
    const fixture = await makeFixture();
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          mcp: {
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();

    const exitCode = await run(
      ["link", "mcp", "--platform", "pi", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      new CaptureStream(),
    );

    assert.equal(exitCode, 0);
    assert.match(stdout.text(), /MCP: context7 -> \.pi\/mcp\.json/);
    const pi = JSON.parse(await readFile(join(fixture.cwd, ".pi", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.deepEqual(Object.keys(pi.mcpServers), ["context7"]);
    await assert.rejects(lstat(join(fixture.cwd, ".mcp.json")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });
  });

  it("continues linking SKILLs when the platform MCP config is invalid", async () => {
    const fixture = await makeFixture();
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
          },
        },
      }),
    );
    await writeFile(join(fixture.cwd, ".mcp.json"), "{ invalid json\n");
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "claude", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.match(stderr.text(), /WARN: skipped MCP config \.mcp\.json/);
    assert.equal(
      await realpath(join(fixture.cwd, ".claude", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.equal(await readFile(join(fixture.cwd, ".mcp.json"), "utf8"), "{ invalid json\n");
  });

  it("rejects --platform for list and repeated platform arguments", async () => {
    const fixture = await makeFixture();
    const listError = new CaptureStream();
    const repeatedError = new CaptureStream();

    assert.equal(
      await run(
        ["list", "--platform", "codex", "--config", fixture.configPath],
        fixture.cwd,
        new CaptureStream(),
        listError,
      ),
      1,
    );
    assert.match(listError.text(), /list does not accept --platform/);

    assert.equal(
      await run(
        [
          "link",
          "dev",
          "--platform",
          "codex",
          "--platform",
          "claude",
          "--config",
          fixture.configPath,
        ],
        fixture.cwd,
        new CaptureStream(),
        repeatedError,
      ),
      1,
    );
    assert.match(repeatedError.text(), /at most one --platform/);
  });

  it("rejects platform values that are not strict lowercase names", async () => {
    const fixture = await makeFixture();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "Codex", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /invalid platform "Codex"; expected codex, claude, pi, or agy/);
  });

  it("rejects the legacy agents platform name", async () => {
    const fixture = await makeFixture();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--platform", "agents", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /invalid platform "agents"; expected codex, claude, pi, or agy/);
  });

  it("warns and skips a platform whose directory path is blocked", async () => {
    const fixture = await makeFixture();
    await writeFile(join(fixture.cwd, ".codex"), "blocked\n");
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.match(stderr.text(), /WARN: skipped platform codex/);
    assert.equal(
      await realpath(join(fixture.cwd, ".claude", "skills", "browser")),
      await realpath(fixture.source),
    );
    assert.equal(
      await realpath(join(fixture.cwd, ".agents", "skills", "browser")),
      await realpath(fixture.source),
    );
  });
});

describe("CLI target directory handling", () => {
  it("links into --path instead of the working directory", async () => {
    const fixture = await makeFixture();
    const target = join(fixture.root, "project");
    await mkdir(target);
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--path", target, "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.equal(
      await realpath(join(target, ".codex", "skills", "browser")),
      await realpath(fixture.source),
    );
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });
    assert.match(stdout.text(), /LINK: \.codex\/skills\/browser/);
  });

  it("resolves a relative --path against the working directory", async () => {
    const fixture = await makeFixture();
    const target = join(fixture.cwd, "nested", "project");
    await mkdir(target, { recursive: true });

    const exitCode = await run(
      ["link", "dev", "--path", "nested/project", "--platform", "codex", "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      new CaptureStream(),
    );

    assert.equal(exitCode, 0);
    assert.equal(
      await realpath(join(target, ".codex", "skills", "browser")),
      await realpath(fixture.source),
    );
  });

  it("writes MCP configuration and base instruction links into --path", async () => {
    const fixture = await makeFixture();
    const target = join(fixture.root, "project");
    const instruction = join(fixture.root, "CLAUDE.template.md");
    await mkdir(target);
    await writeFile(instruction, "# base\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
            baseInstruction: { claude: { PATH: instruction, NAME: "CLAUDE.md" } },
          },
        },
      }),
    );

    const exitCode = await run(
      ["link", "dev", "--platform", "claude", "--path", target, "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      new CaptureStream(),
    );

    assert.equal(exitCode, 0);
    assert.ok((await readFile(join(target, ".mcp.json"), "utf8")).includes("context7"));
    assert.equal(
      await realpath(join(target, ".claude", "CLAUDE.md")),
      await realpath(instruction),
    );
    await assert.rejects(lstat(join(fixture.cwd, ".mcp.json")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".claude")), { code: "ENOENT" });
  });

  it("fails without writing when --path does not exist", async () => {
    const fixture = await makeFixture();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--path", join(fixture.root, "missing"), "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /--path does not exist/);
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.root, "missing")), { code: "ENOENT" });
  });

  it("fails when --path is not a directory", async () => {
    const fixture = await makeFixture();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "dev", "--path", fixture.configPath, "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /--path is not a directory/);
  });

  it("rejects --path for list", async () => {
    const fixture = await makeFixture();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["list", "--path", fixture.cwd, "--config", fixture.configPath],
      fixture.cwd,
      new CaptureStream(),
      stderr,
    );

    assert.equal(exitCode, 1);
    assert.match(stderr.text(), /list does not accept --path/);
  });
});

describe("CLI copy mode handling", () => {
  it("copies skills and base instructions with --copy and overwrites on subsequent runs", async () => {
    const fixture = await makeFixture();
    const instruction = join(fixture.root, "CLAUDE.md");
    await writeFile(instruction, "# v1\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
            baseInstruction: {
              claude: { PATH: instruction, NAME: "CLAUDE.md" },
            },
          },
        },
      }),
    );

    const firstStdout = new CaptureStream();
    const firstStderr = new CaptureStream();
    const firstExit = await run(
      ["link", "dev", "--platform", "claude", "--copy", "--config", fixture.configPath],
      fixture.cwd,
      firstStdout,
      firstStderr,
    );

    assert.equal(firstExit, 0);
    assert.equal(firstStderr.text(), "");
    assert.match(firstStdout.text(), /COPY: \.claude\/skills\/browser <- /);
    assert.match(firstStdout.text(), /MCP: context7 -> \.mcp\.json/);
    assert.match(firstStdout.text(), /BASE \(copy\): \.claude\/CLAUDE\.md <- /);
    assert.doesNotMatch(firstStdout.text(), /\(replaced\)/);

    const copiedSkill = join(fixture.cwd, ".claude", "skills", "browser");
    const copiedBase = join(fixture.cwd, ".claude", "CLAUDE.md");
    assert.equal((await lstat(copiedSkill)).isSymbolicLink(), false);
    assert.equal((await lstat(copiedBase)).isSymbolicLink(), false);
    assert.equal(await readFile(join(copiedSkill, "SKILL.md"), "utf8"), "# browser\n");
    assert.equal(await readFile(copiedBase, "utf8"), "# v1\n");

    // Update sources and add a stale file in destination, then re-run --copy.
    await writeFile(join(fixture.source, "SKILL.md"), "# browser v2\n");
    await writeFile(join(copiedSkill, "stale.txt"), "stale\n");
    await writeFile(instruction, "# v2\n");

    const secondStdout = new CaptureStream();
    const secondStderr = new CaptureStream();
    const secondExit = await run(
      ["link", "dev", "--platform", "claude", "--copy", "--config", fixture.configPath],
      fixture.cwd,
      secondStdout,
      secondStderr,
    );

    assert.equal(secondExit, 0);
    assert.equal(secondStderr.text(), "");
    assert.match(secondStdout.text(), /COPY: \.claude\/skills\/browser <- .*\(replaced\)/);
    assert.match(secondStdout.text(), /BASE \(copy\): \.claude\/CLAUDE\.md <- .*\(replaced\)/);
    assert.equal(await readFile(join(copiedSkill, "SKILL.md"), "utf8"), "# browser v2\n");
    await assert.rejects(lstat(join(copiedSkill, "stale.txt")), { code: "ENOENT" });
    assert.equal(await readFile(copiedBase, "utf8"), "# v2\n");
  });

  it("rejects --copy for list and without a command", async () => {
    const fixture = await makeFixture();
    const listStderr = new CaptureStream();
    const bareStderr = new CaptureStream();

    assert.equal(
      await run(
        ["list", "--copy", "--config", fixture.configPath],
        fixture.cwd,
        new CaptureStream(),
        listStderr,
      ),
      1,
    );
    assert.match(listStderr.text(), /list does not accept --copy/);

    assert.equal(
      await run(["--copy"], fixture.cwd, new CaptureStream(), bareStderr),
      1,
    );
    assert.match(bareStderr.text(), /--copy requires the link command/);
  });

  it("skips .agents/skills.json when --platform agy mode has no skills", async () => {
    const fixture = await makeFixture();
    const agyInstruction = join(fixture.root, "AGENTS.md");
    await writeFile(agyInstruction, "# agy instruction\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          mcpOnly: {
            mcpServers: {
              context7: { type: "remote", url: "https://mcp.context7.com/mcp" },
            },
            baseInstruction: {
              agy: { PATH: agyInstruction, NAME: "AGENTS.md" },
            },
          },
        },
      }),
    );
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();

    const exitCode = await run(
      ["link", "mcpOnly", "--platform", "agy", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.doesNotMatch(stdout.text(), /MANIFEST:/);
    await assert.rejects(lstat(join(fixture.cwd, ".agents", "skills.json")), { code: "ENOENT" });
    assert.equal(
      await realpath(join(fixture.cwd, ".agents", "AGENTS.md")),
      await realpath(agyInstruction),
    );
  });

  it("writes relative .agents/skills.json with --platform agy --copy --path and stays idempotent", async () => {
    const fixture = await makeFixture();
    const target = join(fixture.root, "target-project");
    await mkdir(target);

    const firstStdout = new CaptureStream();
    const firstStderr = new CaptureStream();
    const firstExit = await run(
      ["link", "dev", "--platform", "agy", "--copy", "--path", target, "--config", fixture.configPath],
      fixture.cwd,
      firstStdout,
      firstStderr,
    );

    assert.equal(firstExit, 0);
    assert.equal(firstStderr.text(), "");
    assert.match(firstStdout.text(), /COPY: \.gemini\/skills\/browser <- /);
    assert.match(firstStdout.text(), /MANIFEST: \.agents\/skills\.json -> \.gemini\/skills/);
    assert.equal(
      (await lstat(join(target, ".gemini", "skills", "browser"))).isSymbolicLink(),
      false,
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(target, ".agents", "skills.json"), "utf8")),
      {
        entries: [{ path: ".gemini/skills" }],
      },
    );

    const secondStdout = new CaptureStream();
    const secondStderr = new CaptureStream();
    const secondExit = await run(
      ["link", "dev", "--platform", "agy", "--copy", "--path", target, "--config", fixture.configPath],
      fixture.cwd,
      secondStdout,
      secondStderr,
    );

    assert.equal(secondExit, 0);
    assert.equal(secondStderr.text(), "");
    assert.doesNotMatch(secondStdout.text(), /MANIFEST:/);
  });
});

describe("CLI global scope handling", () => {
  it("links skills, MCP configs, and base instructions into global user paths", async () => {
    const fixture = await makeFixture();
    const fakeHome = join(fixture.root, "home");
    const claudeInstruction = join(fixture.root, "CLAUDE.md");
    const agentsInstruction = join(fixture.root, "AGENTS.md");
    await mkdir(fakeHome);
    await writeFile(claudeInstruction, "# claude\n");
    await writeFile(agentsInstruction, "# agents\n");
    await writeFile(join(fakeHome, ".claude.json"), JSON.stringify({ numStartups: 7 }));
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          global: {
            skills: [fixture.source],
            mcpServers: {
              cua: {
                type: "local",
                command: "/usr/local/bin/cua-driver",
                args: ["mcp"],
                description: "Drive GUI apps",
              },
            },
            baseInstruction: {
              codex: { PATH: agentsInstruction, NAME: "AGENTS.md" },
              claude: { PATH: claudeInstruction, NAME: "CLAUDE.md" },
              pi: { PATH: agentsInstruction, NAME: "AGENTS.md" },
              agy: { PATH: agentsInstruction, NAME: "AGENTS.md" },
            },
          },
        },
      }),
    );

    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await run(
      ["link", "global", "--global", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
      fakeHome,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.match(stdout.text(), /LINK: ~\/\.codex\/skills\/browser -> /);
    assert.match(stdout.text(), /LINK: ~\/\.claude\/skills\/browser -> /);
    assert.match(stdout.text(), /LINK: ~\/\.agents\/skills\/browser -> /);
    assert.match(stdout.text(), /LINK: ~\/\.gemini\/config\/skills\/browser -> /);
    assert.doesNotMatch(stdout.text(), /MANIFEST:/);
    assert.match(stdout.text(), /MCP: cua -> ~\/\.codex\/config\.toml/);
    assert.match(stdout.text(), /MCP: cua -> ~\/\.claude\.json/);
    assert.match(stdout.text(), /MCP: cua -> ~\/\.pi\/agent\/mcp\.json/);
    assert.match(stdout.text(), /MCP: cua -> ~\/\.gemini\/config\/mcp_config\.json/);
    assert.match(stdout.text(), /BASE: ~\/\.codex\/AGENTS\.md -> /);
    assert.match(stdout.text(), /BASE: ~\/\.claude\/CLAUDE\.md -> /);
    assert.match(stdout.text(), /BASE: ~\/\.pi\/agent\/AGENTS\.md -> /);
    assert.match(stdout.text(), /BASE: ~\/\.gemini\/AGENTS\.md -> /);

    assert.equal(await realpath(join(fakeHome, ".agents", "skills", "browser")), await realpath(fixture.source));
    assert.equal(
      await realpath(join(fakeHome, ".gemini", "config", "skills", "browser")),
      await realpath(fixture.source),
    );
    await assert.rejects(lstat(join(fakeHome, ".agents", "skills.json")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fixture.cwd, ".codex")), { code: "ENOENT" });

    const claudeJson = JSON.parse(await readFile(join(fakeHome, ".claude.json"), "utf8")) as {
      numStartups: number;
      mcpServers: Record<string, unknown>;
    };
    assert.equal(claudeJson.numStartups, 7);
    assert.deepEqual(Object.keys(claudeJson.mcpServers), ["cua"]);

    const piMcp = JSON.parse(await readFile(join(fakeHome, ".pi", "agent", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, { description?: string }>;
    };
    assert.equal(piMcp.mcpServers.cua?.description, "Drive GUI apps");

    assert.equal(await realpath(join(fakeHome, ".pi", "agent", "AGENTS.md")), await realpath(agentsInstruction));
    assert.equal(await realpath(join(fakeHome, ".gemini", "AGENTS.md")), await realpath(agentsInstruction));
  });

  it("supports --global --copy without creating symlinks", async () => {
    const fixture = await makeFixture();
    const fakeHome = join(fixture.root, "home");
    const instruction = join(fixture.root, "AGENTS.md");
    await mkdir(fakeHome);
    await writeFile(instruction, "# pi global\n");
    await writeFile(
      fixture.configPath,
      JSON.stringify({
        modes: {
          dev: {
            skills: [fixture.source],
            baseInstruction: {
              pi: { PATH: instruction, NAME: "AGENTS.md" },
            },
          },
        },
      }),
    );

    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const exitCode = await run(
      ["link", "dev", "--platform", "pi", "--global", "--copy", "--config", fixture.configPath],
      fixture.cwd,
      stdout,
      stderr,
      fakeHome,
    );

    assert.equal(exitCode, 0);
    assert.equal(stderr.text(), "");
    assert.match(stdout.text(), /COPY: ~\/\.agents\/skills\/browser <- /);
    assert.match(stdout.text(), /BASE \(copy\): ~\/\.pi\/agent\/AGENTS\.md <- /);
    assert.equal((await lstat(join(fakeHome, ".agents", "skills", "browser"))).isSymbolicLink(), false);
    assert.equal((await lstat(join(fakeHome, ".pi", "agent", "AGENTS.md"))).isSymbolicLink(), false);
    assert.equal(await readFile(join(fakeHome, ".pi", "agent", "AGENTS.md"), "utf8"), "# pi global\n");
  });

  it("rejects invalid --global flag combinations", async () => {
    const fixture = await makeFixture();
    const bareStderr = new CaptureStream();
    const listStderr = new CaptureStream();
    const combinedStderr = new CaptureStream();

    assert.equal(
      await run(["--global"], fixture.cwd, new CaptureStream(), bareStderr),
      1,
    );
    assert.match(bareStderr.text(), /--global requires the link command/);

    assert.equal(
      await run(["list", "--global", "--config", fixture.configPath], fixture.cwd, new CaptureStream(), listStderr),
      1,
    );
    assert.match(listStderr.text(), /list does not accept --global/);

    assert.equal(
      await run(
        ["link", "dev", "--global", "--path", fixture.cwd, "--config", fixture.configPath],
        fixture.cwd,
        new CaptureStream(),
        combinedStderr,
      ),
      1,
    );
    assert.match(combinedStderr.text(), /--global cannot be combined with --path/);
  });

  it("guards project mode against targeting the home directory", async () => {
    const fixture = await makeFixture();
    const fakeHome = join(fixture.root, "home");
    await mkdir(fakeHome);

    for (const [label, args, runCwd] of [
      ["cwd is home", ["link", "dev", "--config", fixture.configPath], fakeHome],
      ["--path ~", ["link", "dev", "--path", "~", "--config", fixture.configPath], fixture.cwd],
      ["--path <home>", ["link", "dev", "--path", fakeHome, "--config", fixture.configPath], fixture.cwd],
    ] as const) {
      const stderr = new CaptureStream();
      const exitCode = await run([...args], runCwd, new CaptureStream(), stderr, fakeHome);
      assert.equal(exitCode, 1, label);
      assert.match(stderr.text(), /use --global/, label);
    }

    await assert.rejects(lstat(join(fakeHome, ".codex")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fakeHome, ".agents")), { code: "ENOENT" });
    await assert.rejects(lstat(join(fakeHome, ".pi")), { code: "ENOENT" });
  });
});
