# Antigravity Codex Orchestrator

Zero-dependency **Node.js 22 ESM** MCP Server and Google Antigravity Plugin that wraps **Codex CLI** as an Orchestrator-style subagent (`Planner ⇄ Executor` loop), featuring **Lean Subagent Mode**, **Git Worktree parallel isolation**, **live `app-server` steering**, **Context Pressure Guard**, and **full non-black-box execution traceability**.

## Key Features

- **Single-Turn Opt-In (`/codex-orchestrator`)**: Strictly non-sticky (`disable-model-invocation: true`). Codex is only invoked on turns where you explicitly trigger `/codex-orchestrator` (or ask for Codex), leaving normal Antigravity turns untouched.
- **Lean Subagent Mode (`lean_mode: true` by default)**: Dynamically mirrors only your active provider/model/auth/catalog configuration from `CODEX_HOME` (or `~/.codex`, following Codex Desktop, CC-Switch, or Magpie) into an isolated `lean-codex-home`, stripping unrelated skills, plugins, MCP servers, `notify` hooks, and `AGENTS.md` without touching your original config.
- **Workspace Alignment (`roots/list` + Strict `cwd`)**: Supports MCP `roots/list` auto-discovery and rejects ambiguous relative paths when no workspace root is known, ensuring Codex always runs inside Antigravity's active workspace.
- **Git Worktree Isolation & Dirty-Repo Snapshot**: Run parallel slices in isolated worktrees (`workspace_mode: "worktree"`), inspect diffs, detect `out_of_scope_edits` against `owned_paths`/`readonly_paths`, and cleanly `apply` or `cleanup`. Dirty-repo baseline snapshots prevent pre-existing untracked/modified files from triggering false positives.
- **Dual Backends (`exec` + `app-server`)**:
  - `exec` (default): `codex exec`, `exec resume`, `exec fork`, `exec review` with `--output-schema` strict structured handbacks.
  - `app-server`: `codex app-server --stdio` JSON-RPC supporting live mid-turn `steer`, `interrupt`, and `compact`.
- **Context Pressure Guard**: Tracks turn/cumulative token usage, cache-hit ratios, and main-context compression savings, emitting `pressure_level` (`low` | `medium` | `high`) and a `handover_seed` when thread rotation is advised.
- **Non-Black-Box Traceability**: Every run persists `prompt.md`, `raw_events.jsonl`, `timeline.jsonl`, `trace.md`, `handback.json`, `changes.patch`, and `stderr.log`, searchable across restarts via `codex_trace` and MCP Resources (`codex://runs`).

## Requirements

- **Node.js** `>= 22.0.0` (zero external npm dependencies)
- **Codex CLI** installed and authenticated (e.g. `codex --version`)
- **Git** (for `worktree` isolation and diff/patch capture)

## Installation

```bash
git clone https://github.com/LLK-LL/antigravity-codex-orchestrator.git
cd antigravity-codex-orchestrator
node scripts/install-plugin.mjs --mode copy
```

> On Windows, `--mode copy` is recommended for Antigravity's plugin scanner. Use `--dry-run` to preview or `--uninstall` to remove.

## MCP Tools (8 Primitives)

| Tool | Purpose |
|---|---|
| `codex_run` | Dispatch a Codex subagent with a structured Plan Contract (`inherit` or `worktree`, `exec` or `app-server`, `lean_mode`, `provider`, `model`, `wait_seconds`). |
| `codex_continue` | Resume an existing `thread_id` with Orchestrator review feedback or revised plan steps. |
| `codex_wait` | Wait for async jobs (`mode: "any" \| "all"`), preventing MCP tool-call timeouts. |
| `codex_status` | Inspect active jobs, live progress, recent events, and recent run history. |
| `codex_fork` | Fork an existing `thread_id` into a new independent branch/session. |
| `codex_review` | Run dedicated read-only code review (`uncommitted`, `base`, or `commit`). |
| `codex_manage` | `cancel`, `diff`, `apply`, `cleanup`, plus live `app-server` controls (`steer`, `interrupt`, `compact`). |
| `codex_trace` | Non-black-box audit & replay: `history`, `timeline`, `event` (verbatim raw JSONL), `search`, `audit` (`trace.md`). |

## Environment Variables

- `CODEX_BIN`: Override Codex CLI binary or launcher script path.
- `CODEX_MCP_SOURCE_HOME`: Explicitly override source `CODEX_HOME` for Lean Mode syncing.
- `CODEX_MCP_STATE_DIR`: Override trace & worktree state directory (default: `~/.gemini/antigravity/codex-orchestrator-state`).
- `CODEX_MCP_LEAN_MODE`: Set `'false'` to disable Lean Mode by default.
- `CODEX_MCP_BACKEND`: Default backend (`'exec'` or `'app-server'`).
- `CODEX_MCP_DEFAULT_PROVIDER` / `CODEX_MCP_DEFAULT_MODEL` / `CODEX_MCP_DEFAULT_SANDBOX`: Optional defaults.
- `CODEX_MCP_MAX_CONCURRENCY`: Max concurrent Codex jobs (default `4`).
- `CODEX_MCP_DEFAULT_WAIT_SECONDS`: Default sync wait before returning `running` (default `240`; `codex_wait` defaults `timeout_seconds` to `250`).

## Testing & Benchmark

```bash
# Run unit + MCP stdio E2E tests (uses test/mock-codex.mjs)
node --test test/*.test.mjs

# Optional live benchmark against your active Codex config (or override via env)
BENCH_MODEL=gpt-6.3-astra node scripts/benchmark.mjs
```

## License

[MIT](LICENSE)
