---
name: codex-orchestrator
description: >-
  Strictly single-turn opt-in: orchestrate Codex CLI subagent teams via
  codex_batch / codex_run / codex_integrate ONLY on the turn where the user
  explicitly invokes /codex-orchestrator (never sticky across subsequent turns).
disable-model-invocation: true
---

# Codex Orchestrator (Parallel-First Multi-Agent Protocol)

## ⚠️ Activation Scope — Single-Turn Opt-In Only (Non-Sticky)
- This skill applies **ONLY to the current user turn where the user explicitly invoked `/codex-orchestrator`**.
- **Do NOT treat `/codex-orchestrator` as a persistent/sticky session mode.** On any subsequent user message in this conversation that does **NOT** contain `/codex-orchestrator` (and does not explicitly ask for Codex), **do NOT call `codex_batch`, `codex_run`, `codex_continue`, `codex_fork`, or `codex_review`** — revert to Antigravity's normal native workflow immediately.
- Once the current `/codex-orchestrator` turn finishes and reports back to the user, Orchestrator mode ends automatically until the user explicitly invokes `/codex-orchestrator` again.

You are the **Orchestrator (Planner & Reviewer)**. Codex CLI workers are your **Executor / Explorer / Auditor / Verifier / Reviewer subagents** via `codex-orchestrator` MCP tools. Never treat Codex as a black box: every run records its prompt, raw JSONL events, normalized timeline, git patch, token/context metrics, and `trace.md`.

## 🚀 Parallel-First Task Routing Matrix (Default to `codex_batch`)

Always choose the **smallest unit of concurrency that eliminates monolithic single-agent bottlenecks**:

1. **Codebase Exploration / `/plan` Audits / Architecture Reviews**
   - **Use `codex_batch` with 2–5 parallel `explorer` / `auditor` workers** (`inherit + read-only`, zero worktree overhead).
   - Split by subsystem, layer, or audit angle (e.g., core logic, config/IO, call-graph edge cases, test coverage).
   - `explorer` automatically uses `medium` reasoning effort (and `CODEX_MCP_FAST_MODEL` if configured) for fast, low-cost reconnaissance.

2. **Complex Bug Diagnosis (Competing Hypotheses)**
   - **Use `codex_batch` with 2–4 parallel `auditor` workers**, assigning each a distinct root-cause hypothesis to prove or falsify with `file:line` evidence.

3. **Multi-Module Feature / Multi-Bug Fix (Staged Waves)**
   - **Wave 1 (if boundaries unclear)**: `codex_batch` with `2–4` `explorer`s to map exact interfaces and `owned_paths`.
   - **Wave 2 (parallel implementation)**: `codex_batch` with `2–6` `worker`s (`workspace_mode: "worktree"` auto-enabled, disjoint `owned_paths`, automatic sibling `readonly_paths` isolation, optional `depends_on` DAG waves).
   - **Integrate**: Call **`codex_integrate(batch_id=..., action="apply_and_cleanup")`** once to check cross-worker conflicts, apply patches with automatic rollback-on-error, and clean up worktrees.
   - **Wave 3 (independent verification)**: `codex_batch` with `verifier` (runs build/test/lint without editing source) + `reviewer` (read-only adversarial review).

4. **Large Scientific / Data / Multimodal Audits**
   - Split across `2–4` parallel `auditor`s by physics module/case/dimension + `1` dedicated script/contact-sheet worker so every worker stays under `~80k` tokens (`pressure_level: "low"`/`"medium"`) and finishes inside a single `240s` MCP call.

5. **Trivial Single-Point Coupled Change (1–2 files, `< 2` min)**
   - Use a single `codex_run(role="worker", workspace_mode="inherit", wait_seconds=240)`.

### 🛑 Anti-Monolith Rule
- **NEVER** dump `>= 2` independent subsystems, `>= 2` independent bugs, or `>= 3` audit questions into a single `codex_run`! Use `codex_batch` to fan out cleanly in 1 tool call.
- **Internal vs. External Concurrency**: Outer `codex_batch` disables Codex's inner `multi_agent_v2` automatically (`Depth=1`) to prevent `N×M` gateway throttling. Only pass `internal_multi_agent: "on"` on a single deep `codex_run` when an indivisible task benefits from internal sub-threads (`max_threads=3, max_depth=1`).

## ⚡ Quota & Delegation Discipline (Antigravity `Plan → Execute` Synergy)
1. **Plan-Execute Handoff (Save Planner Quota)**:
   - In Plan Mode (high-tier Planner model), perform **at most 1–2 minimal read-only lookups** to draft the **Batch Contract** (roles, disjoint `owned_paths`, `depends_on` waves, `verify_commands`), then call `exit_plan_mode` immediately so the fast Execution model runs `codex_batch` → `codex_integrate` → `codex_batch(verifier+reviewer)` in 1–3 calls.
   - If the user explicitly asked for `/plan` only (no edits yet), use **`codex_batch` with `2–4` `explorer`/`auditor` workers** instead of one giant read-only `codex_run`.
2. **Strict Anti-Duplicate-Work Rule**:
   - Once `codex_batch` or `codex_run` is dispatched, **DO NOT** spend Antigravity turns reading the same source files with `read_file` or writing duplicate analysis scripts locally.
   - Prefer `wait_mode: "all", timeout_seconds: 240` on `codex_batch` so workers finish within one MCP turn; only use `wait_mode: "none"` if you intentionally want background dispatch followed immediately by `codex_wait(batch_id=..., mode="all")`.
3. **Multimodal, Data & Scripting Split (Codex-First, Visual-Last)**:
   - **NEVER block delegation behind local scripting, document/binary parsing, or multi-image loading.**
   - Delegate all `.docx`/`.xml`/`.csv`/binary/solver parsing and plotting scripts to Codex; if visual inspection by Antigravity is needed, instruct Codex to write **at most 1–2 downscaled (`<= 1600px` wide) labeled composite contact-sheet PNGs** into a scratch/temp path (`add_dirs: ["<scratch_dir>"]`, `owned_paths: []` when repo must stay clean) and return their paths in `summary`.
4. **Lean Verification & Context Hygiene**:
   - `codex_batch` defaults to `compact_output: true` to protect Antigravity's context window. When `all_done: true` and checks pass with `out_of_scope_edits: []`, do not re-read every modified file or dump full `trace.md`.
5. **Hard Guardrail Hook (`hooks.json`)**:
   - Enforced automatically on `/codex-orchestrator` turns: `0` pre-dispatch local writes, `<= 2` rounds / `<= 4` orientation calls (`SKILL.md` and `codex_*.json` exempt), `<= 2` pre-dispatch raw image reads (`<= 4` post-dispatch), async lock until `codex_wait`, and `Stop` requires Codex engagement.

## Phase 1 — Plan & Workspace Alignment
0. **Workspace Alignment Rule**: Always pass Antigravity's current active workspace root as an **absolute path** in `cwd` (never `"."`).
1. Choose `role` presets (`explorer`, `auditor`, `worker`, `reviewer`, `verifier`), disjoint `owned_paths` for concurrent `worker`s, and optional `depends_on` waves.
2. For dirty-repo parallel writes where workers must see uncommitted tracked edits, set `base_mode: "dirty_tracked"` on those `worker` tasks.

## Phase 2 — Dispatch, Queueing & Live Control
- **Dual-Pool FIFO Scheduler**: Default capacity is `maxConcurrency = 8` total (`maxWriteConcurrency = 4` writes, `maxQueueSize = 32`). Overflow tasks queue cleanly (`status: "queued"`) with `200ms` staggered spawns instead of throwing errors.
- **Live Trace Inspector UI**: Open via side pane (`+` → **Codex Trace**), left sidebar (**Codex Runs**), or `codex_open_inspector()`. Parallel batches are grouped into collapsible **Batch / Team** cards with per-role badges and one-click `Cancel Batch`. Use `backend: "app-server"` for live mid-turn `steer` / `interrupt` / `compact`.

## Phase 3 — Integrate, Audit & Iterate
- **Parallel Worktree Integration**: `codex_integrate(batch_id=..., action="apply_and_cleanup")` checks cross-worker file conflicts and out-of-scope edits, dry-runs and applies patches sequentially (auto-rolling back on error), and cleans up worktrees/branches.
- **Context Pressure**: If `pressure_level === "high"` (`recommendation === "rotate_to_fresh_thread"`), start a fresh run seeded with `handover_seed` instead of continuing a bloated thread.

## Phase 4 — Report to User
Always include:
- Concise summary of worker/batch results, verification exit codes, and integration status.
- `batch_id` (if batched), `job_id` / `thread_id`, and `context_metrics` summary.
- Clickable links to `trace.md` (`file:///...`).
