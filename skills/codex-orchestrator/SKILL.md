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
   - In Plan Mode, perform **at most 1–2 minimal read-only lookups** to draft the **Batch Contract** (roles, algorithm invariants/oracles, disjoint `owned_paths`, `verify_commands`), then call `exit_plan_mode` so Execution runs `codex_batch`/`codex_run`.
   - For core algorithm edits, **never auto-integrate without diff review**: Execution must inspect the diff (or run a blind `reviewer`) and verify `host_audit` before calling `codex_integrate`.
2. **Strict Anti-Duplicate-Work Rule**:
   - While Codex is running, **DO NOT** read the same files or run duplicate scripts locally.
   - Prefer `wait_mode: "all", timeout_seconds: 240` on `codex_batch`.
3. **Multimodal, Data & Scripting Split (Codex-First, Visual-Last)**:
   - **NEVER block delegation behind local scripting, document/binary parsing, or multi-image loading.**
   - Delegate parsing/plotting to Codex; output at most 1–2 downscaled (`<= 1600px`) labeled composite PNGs into a scratch path (`add_dirs: ["<scratch_dir>"]`).
4. **Lightweight Review Gate & Context Hygiene (Diff-First, Zero Nits)**:
   - Write `worker`s default to `worktree` isolation (except ordered overlapping DAG waves). Small diffs (`<= 120` lines / `6 KB`, `<= 12 KB` per batch) are inlined as `diff_preview` alongside 0-token `host_audit` flags.
   - **Small/medium inline diff**: Review `diff_preview` directly (cross-model review focusing on math/invariants, boundary/NaN cases, complexity, silent fallbacks, and test integrity) → `codex_continue` to fix or `codex_integrate(..., review_note="...")` to apply.
   - **Large omitted diff**: Inspect via `codex_manage(action="diff")` or dispatch 1 read-only blind `reviewer` (high-confidence `Blocker`/`Major` only, no worker self-summary).
   - Cap rework at **2 `codex_continue` rounds**; if still unverified or `pressure_level === "high"`, escalate to the user.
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
- **Fail-Closed Worktree Integration**: `codex_integrate(batch_id=..., action="apply_and_cleanup", review_note="...")` enforces diff inspection, checks `host_audit` blocking flags (`unexecuted_verification`, `stale_verification`, `test_or_tolerance_tampered`, `out_of_scope_edits`), checks cross-worker conflicts, applies patches sequentially (auto-rollback on error), and cleans up worktrees.
- **Context Pressure**: If `pressure_level === "high"` (`recommendation === "rotate_to_fresh_thread"`), start a fresh run seeded with `handover_seed` instead of continuing a bloated thread.
- **Failure & Policy-Refusal Recovery**:
  - **Never** silently deliver a partial answer when `counts.failed > 0`, `counts.cancelled > 0`, or any worker's `handback.status` is `failed` / `blocked` / `replan_required`.
  - Inspect `error_category` and `last_error` (surfaced directly in compact digests and `handback.error`):
    - `policy_refusal` (auto fast-failed on `cyber_policy` / safety filter): **do NOT resend the same prompt**; rephrase `goal` and `context` into neutral engineering wording (avoiding security/bypass/exploit terminology) and re-dispatch via `codex_run` (or finish locally if small).
    - `auth_error` / `quota_exhausted` / `invalid_model`: stop and report the blocker to the user.
    - `transient_network` / `rate_limit` / `runtime_error`: inspect `last_error` or `codex_trace(action="timeline", categories=["error"])`, retry once via `codex_run` or `codex_continue`, or fall back locally.
  - Once a failed/cancelled worker reaches terminal state, the guardrail async lock is lifted; if a worker is still `running` with repeated errors, cancel it via `codex_manage(action="cancel", job_id=...)` first.

## Phase 4 — Report to User
Always include:
- **Orchestrator Code-Review Verdict** (3–5 lines: checked invariants/edge cases, `host_audit` flags if any, and real verification exit codes—never parrot Codex's summary).
- `batch_id` (if batched), `job_id` / `thread_id`, integration status, and `context_metrics` summary.
- Clickable links to `trace.md` (`file:///...`).
