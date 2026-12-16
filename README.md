# Antigravity Codex Orchestrator

Zero-dependency **Node.js 22 ESM** MCP Server and Google Antigravity Plugin that wraps **Codex CLI** as an Orchestrator-style subagent (`Planner ⇄ Executor` loop), featuring **Lean Subagent Mode**, **Git Worktree parallel isolation**, **live `app-server` steering**, **Context Pressure Guard**, and **full non-black-box execution traceability**.

## Key Features

- **Single-Turn Opt-In (`/codex-orchestrator`)**: Strictly non-sticky (`disable-model-invocation: true`). Codex is only invoked on turns where you explicitly trigger `/codex-orchestrator` (or ask for Codex), leaving normal Antigravity turns untouched.
- **Hard Delegation Guard Hook (`hooks.json`)**: Native Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) automatically inject `host_conversation_id` for per-conversation scoping, hard-block pre-dispatch local writes/script authoring, cap local orientation (`<= 2` rounds / `<= 4` calls) and pre-dispatch raw image reads (`<= 2`) on `/codex-orchestrator` turns, prevent local duplicate work during async `wait_seconds: 0` jobs, and require a Codex MCP call before `Stop`.
- **Codex-First Multimodal/Contact-Sheet Workflow**: All scripting, document/binary parsing, and data/code audits run inside `codex_run` first; Codex outputs at most 1–2 downscaled (`<= 1600px`) labeled composite contact-sheet PNGs for Antigravity's visual review.
- **Lean Subagent Mode (`lean_mode: true` by default)**: Dynamically mirrors only your active provider/model/auth/catalog configuration from `CODEX_HOME` (or `~/.codex`, following Codex Desktop, CC-Switch, or Magpie) into an isolated `lean-codex-home`, stripping unrelated skills, plugins, MCP servers, `notify` hooks, and `AGENTS.md` without touching your original config.
- **Workspace Alignment (`roots/list` + Strict `cwd`)**: Supports MCP `roots/list` auto-discovery and rejects ambiguous relative paths when no workspace root is known, ensuring Codex always runs inside Antigravity's active workspace.
- **Lightweight Core-Algorithm Review Gate (`v0.6.0`)**: Single write `worker`s default to `worktree` isolation; small diffs (`<= 120` lines / `6 KB`, `<= 12 KB` per batch) are inlined as `diff_preview` with 0-token `host_audit` checks (`unexecuted_verification`, `stale_verification`, `test_or_tolerance_tampered`, `silent_fallback_added`, `out_of_scope_edits`). `codex_integrate` / `codex_manage(action="apply")` require diff inspection + a concise `review_note`, and a bounded `Stop` hook (`blockCap = 1`) prevents dangling worktrees or uninspected diffs.
- **Git Worktree Isolation & Dirty-Repo Snapshot**: Run parallel slices in isolated worktrees (`workspace_mode: "worktree"`), inspect diffs, detect `out_of_scope_edits` against `owned_paths`/`readonly_paths`, and cleanly `apply` or `cleanup`. Dirty-repo baseline snapshots prevent pre-existing untracked/modified files from triggering false positives.
- **Dual Backends (`exec` + `app-server`)**:
  - `exec` (default): `codex exec`, `exec resume`, `exec fork`, `exec review` with `--output-schema` strict structured handbacks.
  - `app-server`: `codex app-server --stdio` JSON-RPC supporting live mid-turn `steer`, `interrupt`, and `compact`.
- **Context Pressure Guard**: Tracks turn/cumulative token usage, cache-hit ratios, and main-context compression savings, emitting `pressure_level` (`low` | `medium` | `high`) and a `handover_seed` when thread rotation is advised.
- **Non-Black-Box Traceability**: Every run persists `prompt.md`, `raw_events.jsonl`, `timeline.jsonl`, `trace.md`, `handback.json`, `changes.patch`, and `stderr.log`, searchable across restarts via `codex_trace` and MCP Resources (`codex://runs`).
- **Live Conversation & Thinking Inspector (MCP App)**: Open **Codex Trace** from Antigravity's side pane (`+` menu) or **Codex Runs** from the left sidebar (or call `codex_open_inspector`) to watch live subagent dialogue, thinking summaries (`reasoning_summary: "detailed"` by default; token-level streaming with `backend: "app-server"`), tool calls, clickable file changes, git diffs, and live `steer` / `interrupt` / `compact` controls. Features per-conversation isolation (**Current Chat** / **All Chats** switcher with live chat-switch detection), a **Multi-Subagent Team Strip & Overview Grid**, and a responsive narrow-pane drawer.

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

## MCP Tools (11 Primitives)

| Tool | Purpose |
|---|---|
| `codex_batch` | Fan out 1–16 multi-role Codex subagents (`explorer`, `auditor`, `worker`, `reviewer`, `verifier`) in a single call with dual-pool FIFO queuing, `depends_on` DAG waves, automatic sibling `readonly_paths` isolation, and compact aggregated handbacks. |
| `codex_integrate` | Verify cross-worker patch conflicts, dry-run (`check`) or sequentially apply worktree patches (with automatic reverse rollback on error), and clean up worktrees/branches. |
| `codex_run` | Dispatch a single Codex subagent with a structured Plan Contract & role preset (`inherit` or `worktree`, `exec` or `app-server`, `lean_mode`, `internal_multi_agent`, `wait_seconds`). |
| `codex_continue` | Resume an existing `thread_id` with Orchestrator review feedback or revised plan steps. |
| `codex_wait` | Wait for async jobs or an entire `batch_id` (`mode: "any" \| "all"`), preventing MCP tool-call timeouts. |
| `codex_status` | Inspect active/queued jobs, active batches, scheduler capacity, and recent run history. |
| `codex_fork` | Fork an existing `thread_id` into a new independent branch/session. |
| `codex_review` | Run dedicated read-only code review (`uncommitted`, `base`, or `commit`). |
| `codex_manage` | `cancel`, `diff`, `apply`, `cleanup` (per job or `batch_id`), plus live `app-server` controls (`steer`, `interrupt`, `compact`). |
| `codex_trace` | Non-black-box audit & replay: `history`, `timeline`, `event` (verbatim raw JSONL), `search`, `audit` (`trace.md`). |
| `codex_open_inspector` | Open the interactive **Codex Trace** / **Codex Runs** MCP App UI to watch live subagent teams, conversations, thinking, and diffs. |

## Environment Variables

- `CODEX_BIN`: Override Codex CLI binary or launcher script path.
- `CODEX_MCP_SOURCE_HOME`: Explicitly override source `CODEX_HOME` for Lean Mode syncing.
- `CODEX_MCP_STATE_DIR`: Override trace & worktree state directory (default: `~/.gemini/antigravity/codex-orchestrator-state`).
- `CODEX_MCP_ANNOTATIONS_DIR`: Optional override for the host `.pbtxt` annotations directory used for active-conversation tracking (or `'none'` to disable).
- `CODEX_MCP_LEAN_MODE`: Set `'false'` to disable Lean Mode by default.
- `CODEX_MCP_WINDOWS_SANDBOX`: Windows Lean Mode `[windows].sandbox` setting (`'unelevated'` default on Windows, or `'elevated'` / `'preserve'` / `'off'`).
- `CODEX_MCP_BACKEND`: Default backend (`'exec'` or `'app-server'`).
- `CODEX_MCP_DEFAULT_PROVIDER` / `CODEX_MCP_DEFAULT_MODEL` / `CODEX_MCP_DEFAULT_SANDBOX`: Optional defaults.
- `CODEX_MCP_FAST_MODEL` / `CODEX_MCP_FAST_PROVIDER`: Optional lightweight model/provider for `explorer` & `verifier` roles.
- `CODEX_MCP_EXPLORER_EFFORT` / `CODEX_MCP_VERIFIER_EFFORT`: Default reasoning effort for `explorer` / `verifier` (default `'medium'`).
- `CODEX_MCP_INTERNAL_MULTI_AGENT`: Default Depth-1 inner `multi_agent_v2` policy (`'off'` default, or `'on'`).
- `CODEX_MCP_MAX_CONCURRENCY`: Max total concurrent Codex jobs (default `8`).
- `CODEX_MCP_MAX_WRITE_CONCURRENCY`: Max concurrent write-capable Codex jobs (default `4`).
- `CODEX_MCP_MAX_QUEUE_SIZE`: Max active + queued jobs before rejecting (default `32`).
- `CODEX_MCP_SPAWN_STAGGER_MS`: Minimum delay in ms between consecutive batch spawns (default `200`).
- `CODEX_MCP_DEFAULT_WAIT_SECONDS`: Default sync wait before returning `running` (default `240`; `codex_wait` defaults `timeout_seconds` to `250`).
- `CODEX_ORCHESTRATOR_GUARD`: Set `'0'` or `'false'` to disable the hard delegation guard hook.
- `CODEX_ORCHESTRATOR_MAX_PRE_INVOCATIONS`: Max pre-dispatch model rounds before locking local exploration (default `2`).
- `CODEX_ORCHESTRATOR_MAX_ORIENTATION_CALLS`: Max pre-dispatch local orientation tool calls (default `4`).
- `CODEX_ORCHESTRATOR_MAX_PRE_IMAGES`: Max raw image reads before dispatching Codex (default `2`).
- `CODEX_ORCHESTRATOR_MAX_POST_IMAGES`: Max image reads after dispatching Codex (default `4`).
- `CODEX_MCP_REVIEW_GATE`: Review gate mode (`'lean'` default | `'strict'` requiring independent reviewer | `'off'`).
- `CODEX_MCP_SINGLE_WORKER_WORKTREE`: Isolate single write workers in worktree (`'true'` default when gate enabled).
- `CODEX_MCP_INLINE_DIFF_MAX_LINES` / `CODEX_MCP_INLINE_DIFF_MAX_BYTES` / `CODEX_MCP_BATCH_INLINE_DIFF_MAX_BYTES`: Micro-diff inline caps (defaults `120` lines, `6144` bytes, `12288` bytes/batch).
- `CODEX_ORCHESTRATOR_STOP_BLOCK_CAP`: Max `Stop` review-gate blocks per turn (default `1`).
- `CODEX_ORCHESTRATOR_HUMAN_APPROVE_INTEGRATE`: Set `'1'` to trigger `force_ask` confirmation before applying patches to main workspace.

## Testing & Benchmark

```bash
# Run unit + MCP stdio E2E tests (uses test/mock-codex.mjs)
node --test test/*.test.mjs

# Optional live benchmark against your active Codex config (or override via env)
BENCH_MODEL=gpt-6.3-astra node scripts/benchmark.mjs
```

## License

[MIT](LICENSE)
