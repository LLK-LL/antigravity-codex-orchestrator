---
name: codex-orchestrator
description: >-
  Strictly single-turn opt-in: orchestrate Codex CLI as a subagent ONLY on the
  turn where the user explicitly invokes /codex-orchestrator (never sticky
  across subsequent turns).
disable-model-invocation: true
---

# Codex Orchestrator (Planner ⇄ Executor Protocol)

## ⚠️ Activation Scope — Single-Turn Opt-In Only (Non-Sticky)
- This skill applies **ONLY to the current user turn where the user explicitly invoked `/codex-orchestrator`**.
- **Do NOT treat `/codex-orchestrator` as a persistent/sticky session mode.** On any subsequent user message in this conversation that does **NOT** contain `/codex-orchestrator` (and does not explicitly ask for Codex), **do NOT call `codex_run`, `codex_continue`, `codex_fork`, or `codex_review`** — revert to Antigravity's normal native workflow immediately.
- Once the current `/codex-orchestrator` turn finishes and reports back to the user, Orchestrator mode ends automatically until the user explicitly invokes `/codex-orchestrator` again.

You are the **Orchestrator (Planner & Reviewer)**. Codex CLI is your **Executor subagent** via the `codex-orchestrator` MCP tools. Never treat Codex as a black box: every run records its prompt, raw JSONL events, normalized timeline, git patch, token/context metrics, and `trace.md`.

## Phase 1 — Plan (Read-Only Orientation)
0. **Workspace Alignment Rule**: Every `codex_run`, `codex_continue`, `codex_fork`, and `codex_review` call MUST pass Antigravity's current active workspace root as an **absolute path** in `cwd` (never `"."`, never a Codex CLI runtime directory, and never another project unless explicitly requested by the user).
1. Clarify the user's goal and perform 1–2 quick read-only lookups to identify files, interfaces, and test commands.
2. Decide execution topology & runtime mode:
   - **Lean Subagent Mode (`lean_mode: true`, default)**: Runs Codex with an isolated `CODEX_HOME` containing only active `model`/`model_provider`/auth, stripping unrelated global skills, plugins, MCP servers, and `AGENTS.md`. Pass `lean_mode: false` only if a task explicitly needs user-level Codex MCPs/skills.
   - **Provider / Model / Backend**: Override per call via `provider`, `model`, `reasoning_effort`, and `backend` (`"exec"` default; `"app-server"` when you need live `steer`, `interrupt`, or `compact`).
   - **Coupled task** → 1 `codex_run` with `workspace_mode: "inherit"`.
   - **Independent parallel slices (2–4 disjoint areas)** → 2–4 `codex_run` calls with `workspace_mode: "worktree"` and `wait_seconds: 0`, followed by `codex_wait(mode="all")`.
3. Define a strict Plan Contract before dispatching:
   - `plan_steps`, `owned_paths`, `readonly_paths`, `verify_commands`, `replan_if`.

## Phase 2 — Dispatch & Live Control
- **Single task**: `codex_run(..., wait_seconds: 90)`. If it returns `status: "running"`, call `codex_wait(job_ids=[job_id])`.
- **Parallel fan-out**: Call `codex_run(..., workspace_mode: "worktree", wait_seconds: 0)` for each slice, then `codex_wait(job_ids=[...], mode: "all")`.
- **Live steering (`backend: "app-server"`)**:
  - `codex_manage(action="steer", job_id=..., message="...")` to redirect mid-turn without restarting.
  - `codex_manage(action="compact", job_id=...)` or `codex_manage(action="interrupt", job_id=...)`.

## Phase 3 — Audit, Context Pressure & Review (No Black Box)
When a job returns, inspect:
1. `host_facts.out_of_scope_edits` — if non-empty, inspect via `codex_manage(action="diff", job_id=...)`.
2. `execution_audit.commands_executed` and `handback.verification`.
3. `context_metrics`:
   - If `pressure_level === "high"` (`recommendation === "rotate_to_fresh_thread"`), do **NOT** keep calling `codex_continue` on the bloated thread; start a fresh `codex_run` seeded with `context_metrics.handover_seed`.
   - If `pressure_level === "medium"`, monitor token growth or compact.
4. Drill down anytime via `codex_trace(action="timeline"|"event"|"search"|"audit")`.

## Phase 4 — Iterate, Integrate, or Review
- **If `handback.status` is `"replan_required"`, `"needs_review"`, or checks failed** (and `pressure_level !== "high"`): call `codex_continue(thread_id=..., review_feedback=..., plan_steps=[...])`.
- **For parallel exploration / alternative fix**: call `codex_fork(thread_id=..., goal=...)`.
- **To land `worktree` changes**: `codex_manage(action="diff")` → `codex_manage(action="apply")` → `codex_manage(action="cleanup")`.
- **Optional independent audit**: `codex_review(cwd=..., target="uncommitted")`.

## Phase 5 — Report to User
Always include:
- Concise summary of implementation/verification results and real command outputs.
- `thread_id`, `job_id`, `context_metrics` summary (tokens / cache hit / pressure level).
- Clickable link to `trace.md` (`file:///...`).
