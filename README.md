# @yonge/agents-sync

Sync SKILL directories, MCP configurations, and base instructions across Agent platforms.

## Usage

By default, the CLI searches the following locations in order:

1. `~/.yonge/linker.config.jsonc`
2. `~/.yonge/linker.config.json`
3. `linker.config.jsonc` in the current working directory
4. `linker.config.json` in the current working directory

JSONC comments and trailing commas are supported. Plain JSON remains compatible. See `linker.config.example.jsonc` for a commented configuration example:

```jsonc
{
  // Configure one object per mode.
  "modes": {
    "dev": {
      "skills": [
        "/path/to/skills/browser",
        "../skills/documents"
      ],
      "mcpServers": {
        "filesystem": {
          "type": "local",
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
          "env": {
            "NODE_ENV": "development",
            "LOG_LEVEL": "info"
          },
          "startup_timeout_sec": 120,
        },
        "context7": {
          "type": "remote",
          "url": "https://mcp.context7.com/mcp",
          "headers": {
            "Authorization": "Bearer YOUR_TOKEN",
            "X-Client-Name": "agents-sync"
          },
        }
      },

      "baseInstruction": {
        "claude": { "PATH": "../CLAUDE.md", "NAME": "CLAUDE.md" },
        "codex": { "PATH": "../AGENTS.md", "NAME": "AGENTS.md" },
        "pi": { "PATH": "../AGENTS.md", "NAME": "AGENTS.md" },
        "agy": { "PATH": "../AGENTS.md", "NAME": "AGENTS.md" }
      }
    },
  },
}
```

Each mode must contain `skills`, `mcpServers`, or `baseInstruction`. The previous array-only mode format is not supported. Each SKILL source directory must contain `SKILL.md`; relative source paths are resolved relative to the configuration file.

A `baseInstruction` entry supports only the platform keys `codex`, `claude`, `pi`, and `agy`, and each entry supports only non-empty `PATH` and `NAME` fields. `PATH` must point to a file. `NAME` must be a single filename. Relative `PATH` values are resolved relative to the configuration file.

```bash
npx @yonge/agents-sync list
npx @yonge/agents-sync link dev --platform codex
npx @yonge/agents-sync link dev --platform pi
npx @yonge/agents-sync link dev --platform agy
npx @yonge/agents-sync link dev research --platform codex
npx @yonge/agents-sync link dev --copy
npx @yonge/agents-sync link dev --config /path/to/linker.config.json
npx @yonge/agents-sync link dev --path ../other-project
npx @yonge/agents-sync link global --global
```

The `--config` option overrides the default search for that command only.

The `--path` option writes all SKILL links, MCP configurations, and base instruction links into the given directory instead of the current working directory. Relative values resolve against the current working directory, and `~` is expanded. The directory must already exist and be a directory; otherwise the command exits without making changes. Configuration lookup is not affected, so a global configuration keeps working from any directory. `--path` applies to `link` only and cannot be combined with `--global`.

The `--global` option switches from project scope to user-level scope under `$HOME` (`~`). Without `--global` or `--path`, `link` targets the current working directory in project scope; targeting `$HOME` in project scope (either from `~` or via `--path ~`) is rejected with an error instructing you to use `--global`. `--global` applies to `link` only.

The `--copy` option copies SKILL directories (dereferencing nested symlinks) and base instruction files instead of creating symlinks. In copy mode, existing symlinks, regular files, and directories at the destination are replaced cleanly (removing stale files from previous copies); overlapping source and destination paths are skipped with a warning. `--copy` applies to `link` only.

Supported platforms are `codex`, `claude`, `pi`, and `agy`. Omitting `--platform` processes all four platforms.

The `link` command accepts one or more modes. Modes are merged from left to right; a later mode replaces an earlier mode's same-name SKILL, MCP server, or same-platform base instruction. Repeated identical SKILL paths are deduplicated. If any requested mode does not exist, the command exits before making changes.

### Project scope (default / `--path <dir>`)

| Platform | SKILL directory | Project MCP config | Base instruction link |
| --- | --- | --- | --- |
| `codex` | `.codex/skills` | `.codex/config.toml` | Project root `NAME` |
| `claude` | `.claude/skills` | `.mcp.json` | `.claude/NAME` |
| `pi` | `.agents/skills` | `.pi/mcp.json` | Project root `NAME` |
| `agy` | `.gemini/skills` (registered in `.agents/skills.json`) | `.agents/mcp_config.json` | `.agents/NAME` |

### Global scope (`--global`)

| Platform | SKILL directory | User MCP config | Base instruction link |
| --- | --- | --- | --- |
| `codex` | `~/.codex/skills` | `~/.codex/config.toml` | `~/.codex/NAME` |
| `claude` | `~/.claude/skills` | `~/.claude.json` (top-level `mcpServers`) | `~/.claude/NAME` |
| `pi` | `~/.agents/skills` | `~/.pi/agent/mcp.json` | `~/.pi/agent/NAME` |
| `agy` | `~/.gemini/config/skills` | `~/.gemini/config/mcp_config.json` | `~/.gemini/NAME` |

The `pi` platform targets Pi's coding agent layout: in project scope it uses the tool-agnostic `.agents/skills` directory and `.pi/mcp.json` (which overrides `~/.pi/agent/mcp.json`); in global scope it uses `~/.agents/skills`, `~/.pi/agent/mcp.json`, and `~/.pi/agent/NAME`.

The `agy` platform targets Google Antigravity Agent's layout: in project scope it uses `.gemini/skills` for SKILLs (automatically registered in `.agents/skills.json` via incremental merge whenever the selected mode configures `skills`; skipped when `skills` is empty), `.agents/mcp_config.json` for project MCP servers (using `command`/`args`/`env` for stdio and `serverUrl` for Streamable HTTP, without a `type` field), and `.agents/NAME` for base instructions (such as `.agents/AGENTS.md` or `.agents/GEMINI.md`). In global scope it writes directly to `~/.gemini/config/skills`, `~/.gemini/config/mcp_config.json`, and `~/.gemini/NAME` without creating `.agents/skills.json`.

Links are created in platform `skills` directories under the target directory (the current working directory, `--path`, or the global user directories under `--global`). Existing symlinks with the same name are replaced. Existing files and directories are left untouched and skipped silently. Invalid source paths and MCP definitions are skipped with a warning on stderr.

MCP configurations are merged by service name. Existing unrelated settings and MCP services (including unrelated top-level keys in `~/.claude.json`) are preserved; a configured service replaces an existing service with the same name. Environment variables and headers are written exactly as configured and are not expanded or printed.

Both local and remote MCP entries accept an optional `startup_timeout_sec` positive integer. Codex writes it as `startup_timeout_sec` in seconds. Claude Code, `pi`, and `agy` ignore it (Claude Code and Pi lack an equivalent per-server startup timeout field, and Antigravity's `timeoutSeconds` caps both connection and tool calls while already defaulting to 300s/180s).

Both local and remote MCP entries also accept an optional non-empty `description`. Only the `pi` platform writes it, because Pi's `mcp.json` is the only target format with an equivalent field; Codex, Claude Code, and Antigravity have no such field, so it is dropped for them. The value is written exactly as configured.

Remote MCP entries accept an optional `oauth` object with a required non-empty `clientId` string, used to pin a pre-registered OAuth client instead of letting the platform register one dynamically. `oauth` is rejected on local servers. Each platform receives its own field spelling:

| Platform | Written form |
| --- | --- |
| `codex` | `[mcp_servers.<name>.oauth]` with `client_id` |
| `claude` | `"oauth": { "clientId": "..." }` |
| `pi` | `"oauth": { "clientId": "..." }` |
| `agy` | `"oauth": { "clientId": "..." }` |

OAuth tokens are not part of the project configuration. Codex still requires a per-machine `codex mcp login <name>`, and Claude Code, Pi, and Antigravity authenticate on their own. Both Codex and Pi also require a project to be trusted before reading project-level MCP configuration: Codex checks `[projects."<path>"]` with `trust_level = "trusted"` in `~/.codex/config.toml`, and Pi checks `~/.pi/agent/trust.json`.

Base instruction `PATH` values and destination conflicts are checked before any changes are made. If a selected `PATH` does not point to a file, or multiple selected base instructions resolve to the same destination, the command exits without writing SKILL, MCP, or base instruction changes. Existing base instruction symlinks are replaced; existing regular files or directories are kept and reported as warnings. Destination comparisons follow the current filesystem's casing behavior.
