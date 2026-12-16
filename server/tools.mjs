export const INSPECTOR_APP_URI = 'ui://codex-orchestrator/inspector.html';

export function registerCodexTools(server, jobManager) {
  server.registerTool(
    {
      name: 'codex_run',
      description:
        "[Explicit /codex-orchestrator turn only: do NOT call automatically on follow-up turns unless the user's latest message explicitly invoked /codex-orchestrator or asked for Codex.] Dispatch a single Codex CLI subagent with a structured Orchestrator Plan and role preset (explorer, auditor, worker, reviewer, verifier). For multi-subsystem exploration, multi-angle audits, competing-hypothesis debugging, or parallel edits across >=2 areas, prefer `codex_batch` instead of cramming everything into one `codex_run`.",
      inputSchema: {
        type: 'object',
        required: ['cwd', 'goal'],
        properties: {
          cwd: { type: 'string', description: "Absolute path of Antigravity's current active workspace directory (or auto-resolved from MCP roots/list if omitted)." },
          goal: { type: 'string', description: 'High-level goal for this Codex subagent.' },
          role: { type: 'string', enum: ['explorer', 'auditor', 'worker', 'reviewer', 'verifier'], default: 'worker', description: 'Subagent role preset controlling sandbox, workspace_mode, and reasoning_effort defaults.' },
          worker_name: { type: 'string', description: 'Optional human-readable label for this worker.' },
          batch_id: { type: 'string', description: 'Optional batch_id to associate this run with.' },
          context: { type: 'string', description: 'Relevant background context or interface contracts.' },
          plan_steps: { type: 'array', items: { type: 'string' }, description: 'Ordered execution steps.' },
          owned_paths: { type: 'array', items: { type: 'string' }, description: 'Files/globs Codex is allowed to modify.' },
          readonly_paths: { type: 'array', items: { type: 'string' }, description: 'Files/globs Codex must NOT modify.' },
          verify_commands: { type: 'array', items: { type: 'string' }, description: 'Commands Codex must run to verify its work.' },
          pitfalls: { type: 'array', items: { type: 'string' }, description: 'Known pitfalls or constraints.' },
          replan_if: { type: 'array', items: { type: 'string' }, description: 'Conditions where Codex must stop and hand back for re-planning.' },
          workspace_mode: { type: 'string', enum: ['inherit', 'worktree'], default: 'inherit' },
          base_ref: { type: 'string', description: 'Git ref for worktree base (default HEAD).' },
          base_mode: { type: 'string', enum: ['head', 'dirty_tracked'], default: 'head', description: 'Worktree baseline: HEAD or snapshot of uncommitted tracked changes (git stash create).' },
          sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], default: 'workspace-write' },
          add_dirs: { type: 'array', items: { type: 'string' }, description: 'Additional writable directories alongside cwd (maps to codex exec --add-dir; safer than danger-full-access for writing outputs to a scratch directory).' },
          approve_for_me: { type: 'boolean', default: true },
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string', description: 'Override model_provider (e.g. "custom", "OpenAI").' },
          profile: { type: 'string', description: 'Optional Codex config profile (-p).' },
          lean_mode: { type: 'boolean', default: true, description: 'Use isolated lean CODEX_HOME stripping unrelated skills/plugins/MCPs (default true).' },
          backend: { type: 'string', enum: ['exec', 'app-server'], default: 'exec', description: 'Execution backend (exec default; app-server enables live steer/interrupt/compact).' },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          reasoning_summary: { type: 'string', enum: ['auto', 'concise', 'detailed', 'none'], description: 'Model reasoning summary verbosity (defaults to CODEX_MCP_REASONING_SUMMARY / detailed).' },
          show_raw_reasoning: { type: 'boolean', description: 'Request raw agent reasoning when supported by the model/provider.' },
          internal_multi_agent: { type: 'string', enum: ['off', 'on'], default: 'off', description: 'Optionally allow Codex internal multi_agent_v2 (capped at max_threads=3, max_depth=1) for a single deep run.' },
          allow_queue: { type: 'boolean', default: true, description: 'Queue FIFO when concurrency pool is full instead of failing immediately.' },
          extra_config: { type: 'array', items: { type: 'string' }, description: 'Extra -c key=value overrides.' },
          wait_seconds: { type: 'number', description: 'Seconds to wait before returning running/queued status (default 240; set 0 for async background dispatch).' },
          host_conversation_id: { type: 'string', description: 'Optional Antigravity main conversation ID (auto-populated for Trace UI scoping).' },
        },
      },
    },
    (args, callMeta) => jobManager.dispatchRun(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_batch',
      description:
        "[Explicit /codex-orchestrator turn only] Fan out 1–16 Codex subagents in a single tool call (parallel exploration, multi-angle audits, competing-hypothesis debugging, multi-worktree edits, or verifier+reviewer checks) with dual-pool FIFO queuing, optional depends_on DAG waves, automatic sibling readonly isolation, and compact aggregated handbacks.",
      inputSchema: {
        type: 'object',
        required: ['cwd', 'tasks'],
        properties: {
          cwd: { type: 'string', description: "Absolute path of Antigravity's current active workspace directory." },
          title: { type: 'string', description: 'Short team/batch title shown in Codex Trace UI.' },
          tasks: {
            type: 'array',
            minItems: 1,
            maxItems: 16,
            items: {
              type: 'object',
              required: ['goal'],
              properties: {
                id: { type: 'string', description: 'Unique task key referenced by depends_on (defaults to worker_1..N).' },
                worker_name: { type: 'string', description: 'Display name for this worker.' },
                role: { type: 'string', enum: ['explorer', 'auditor', 'worker', 'reviewer', 'verifier'], default: 'worker' },
                goal: { type: 'string' },
                context: { type: 'string' },
                plan_steps: { type: 'array', items: { type: 'string' } },
                owned_paths: { type: 'array', items: { type: 'string' } },
                readonly_paths: { type: 'array', items: { type: 'string' } },
                verify_commands: { type: 'array', items: { type: 'string' } },
                pitfalls: { type: 'array', items: { type: 'string' } },
                replan_if: { type: 'array', items: { type: 'string' } },
                depends_on: { type: 'array', items: { type: 'string' }, description: 'Upstream task ids that must complete before this task starts (receives upstream summaries automatically).' },
                cwd: { type: 'string' },
                workspace_mode: { type: 'string', enum: ['inherit', 'worktree'] },
                base_ref: { type: 'string' },
                base_mode: { type: 'string', enum: ['head', 'dirty_tracked'] },
                sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
                add_dirs: { type: 'array', items: { type: 'string' } },
                approve_for_me: { type: 'boolean' },
                skip_git_repo_check: { type: 'boolean' },
                model: { type: 'string' },
                provider: { type: 'string' },
                profile: { type: 'string' },
                lean_mode: { type: 'boolean' },
                backend: { type: 'string', enum: ['exec', 'app-server'] },
                reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
                reasoning_summary: { type: 'string', enum: ['auto', 'concise', 'detailed', 'none'] },
                show_raw_reasoning: { type: 'boolean' },
                extra_config: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          wait_mode: { type: 'string', enum: ['all', 'any', 'none'], default: 'all' },
          timeout_seconds: { type: 'number', default: 240 },
          fail_fast: { type: 'boolean', default: false },
          auto_isolate_readonly: { type: 'boolean', default: true, description: 'Automatically add concurrent sibling write tasks owned_paths to each workers readonly_paths.' },
          overlap_policy: { type: 'string', enum: ['reject', 'serialize', 'allow'], default: 'reject', description: 'How to handle concurrent write tasks with overlapping owned_paths.' },
          compact_output: { type: 'boolean', default: true, description: 'Return compact worker digests to preserve Antigravity context.' },
          host_conversation_id: { type: 'string', description: 'Optional Antigravity main conversation ID (auto-populated for Trace UI scoping).' },
        },
      },
    },
    (args, callMeta) => jobManager.dispatchBatch(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_integrate',
      description:
        'Verify cross-worker patch conflicts, dry-run or apply worktree patches sequentially (with automatic reverse rollback on error), and clean up worktrees/branches for a batch or list of job_ids.',
      inputSchema: {
        type: 'object',
        properties: {
          batch_id: { type: 'string', description: 'Target batch_id returned by codex_batch.' },
          job_ids: { type: 'array', items: { type: 'string' }, description: 'Explicit list of worktree job_ids to integrate.' },
          action: { type: 'string', enum: ['check', 'apply', 'cleanup', 'apply_and_cleanup'], default: 'apply_and_cleanup' },
          three_way: { type: 'boolean', default: false },
          allow_out_of_scope: { type: 'boolean', default: false },
          rollback_on_error: { type: 'boolean', default: true },
          include_failed: { type: 'boolean', default: false, description: 'Allow integrating patches from non-completed (failed/cancelled) worktree jobs.' },
          review_note: { type: 'string', description: 'Concise code-review verdict summarizing checked algorithm invariants and edge cases before applying.' },
          waive_flags: { type: 'array', items: { type: 'string' }, description: 'Optional blocking host_audit flag codes explicitly waived.' },
          waive_reason: { type: 'string', description: 'Justification required when waive_flags is non-empty.' },
          reviewer_job_id: { type: 'string', description: 'Optional independent codex_review / reviewer job_id satisfying strict review gate.' },
        },
      },
    },
    (args) => jobManager.integrateBatch(args),
  );

  server.registerTool(
    {
      name: 'codex_continue',
      description:
        "[Explicit /codex-orchestrator turn only: do NOT call automatically on follow-up turns unless the user's latest message explicitly invoked /codex-orchestrator or asked for Codex.] Continue an existing Codex thread (via `codex exec resume` or `app-server` `thread/resume`) with Orchestrator review feedback or revised plan steps, preserving full warm context.",
      inputSchema: {
        type: 'object',
        required: ['thread_id', 'review_feedback'],
        properties: {
          thread_id: { type: 'string', description: 'Codex thread_id returned by a prior codex_run or codex_fork.' },
          review_feedback: { type: 'string', description: 'Review findings, decisions, or next instructions.' },
          cwd: { type: 'string', description: "Absolute path of Antigravity's current active workspace directory (defaults to parent thread / MCP roots/list)." },
          plan_steps: { type: 'array', items: { type: 'string' } },
          owned_paths: { type: 'array', items: { type: 'string' } },
          readonly_paths: { type: 'array', items: { type: 'string' } },
          verify_commands: { type: 'array', items: { type: 'string' } },
          replan_if: { type: 'array', items: { type: 'string' } },
          sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Optional sandbox override (defaults to parent thread sandbox).' },
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string' },
          profile: { type: 'string' },
          lean_mode: { type: 'boolean' },
          backend: { type: 'string', enum: ['exec', 'app-server'] },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          reasoning_summary: { type: 'string', enum: ['auto', 'concise', 'detailed', 'none'] },
          show_raw_reasoning: { type: 'boolean' },
          extra_config: { type: 'array', items: { type: 'string' } },
          wait_seconds: { type: 'number' },
          host_conversation_id: { type: 'string', description: 'Optional Antigravity main conversation ID (auto-populated for Trace UI scoping).' },
        },
      },
    },
    (args, callMeta) => jobManager.dispatchContinue(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_wait',
      description: 'Wait for one or more async Codex jobs or an entire batch_id to complete (mode: any | all) without hitting MCP call timeouts.',
      inputSchema: {
        type: 'object',
        properties: {
          job_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
          batch_id: { type: 'string', description: 'Optional batch_id to wait on (alternative to job_ids).' },
          mode: { type: 'string', enum: ['any', 'all'], default: 'all' },
          timeout_seconds: { type: 'number', default: 250 },
        },
      },
    },
    (args) => jobManager.waitForJobs(args),
  );

  server.registerTool(
    {
      name: 'codex_status',
      description: 'Check active/queued Codex jobs, active batches, scheduler capacity, and recent run history.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Optional specific job_id to inspect.' },
          batch_id: { type: 'string', description: 'Optional specific batch_id to inspect.' },
          include_recent_events: { type: 'number', default: 10 },
          compact: { type: 'boolean', default: true, description: 'Return compact digests to keep response under context limits.' },
          history_limit: { type: 'number', default: 5, description: 'Max recent history entries in overview mode (1..20).' },
        },
      },
    },
    (args) => jobManager.getStatus(args),
  );

  server.registerTool(
    {
      name: 'codex_fork',
      description: "[Explicit /codex-orchestrator turn only: do NOT call automatically on follow-up turns unless the user's latest message explicitly invoked /codex-orchestrator or asked for Codex.] Fork an existing Codex thread into a new independent branch/session for parallel exploration or alternative fixes.",
      inputSchema: {
        type: 'object',
        required: ['thread_id', 'goal'],
        properties: {
          thread_id: { type: 'string' },
          goal: { type: 'string' },
          cwd: { type: 'string', description: "Absolute path of Antigravity's current active workspace directory (defaults to parent thread / MCP roots/list)." },
          context: { type: 'string' },
          plan_steps: { type: 'array', items: { type: 'string' } },
          owned_paths: { type: 'array', items: { type: 'string' } },
          readonly_paths: { type: 'array', items: { type: 'string' } },
          verify_commands: { type: 'array', items: { type: 'string' } },
          replan_if: { type: 'array', items: { type: 'string' } },
          workspace_mode: { type: 'string', enum: ['inherit', 'worktree'], default: 'inherit' },
          base_ref: { type: 'string' },
          sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], description: 'Optional sandbox override (defaults to parent thread sandbox).' },
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string' },
          profile: { type: 'string' },
          lean_mode: { type: 'boolean' },
          backend: { type: 'string', enum: ['exec', 'app-server'] },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          reasoning_summary: { type: 'string', enum: ['auto', 'concise', 'detailed', 'none'] },
          show_raw_reasoning: { type: 'boolean' },
          extra_config: { type: 'array', items: { type: 'string' } },
          wait_seconds: { type: 'number' },
          host_conversation_id: { type: 'string', description: 'Optional Antigravity main conversation ID (auto-populated for Trace UI scoping).' },
        },
      },
    },
    (args, callMeta) => jobManager.dispatchFork(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_review',
      description: "[Explicit /codex-orchestrator turn only: do NOT call automatically on follow-up turns unless the user's latest message explicitly invoked /codex-orchestrator or asked for Codex.] Run a dedicated read-only Codex code review (`codex exec review`) against uncommitted changes, a base branch, or a commit SHA.",
      inputSchema: {
        type: 'object',
        required: ['cwd'],
        properties: {
          cwd: { type: 'string', description: "Absolute path of Antigravity's current active workspace directory (or auto-resolved from MCP roots/list if omitted)." },
          target: { type: 'string', enum: ['uncommitted', 'base', 'commit'], default: 'uncommitted' },
          base_branch: { type: 'string' },
          commit_sha: { type: 'string' },
          title: { type: 'string' },
          instructions: { type: 'string', description: 'Optional custom review instructions.' },
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string' },
          profile: { type: 'string' },
          lean_mode: { type: 'boolean', default: true },
          backend: { type: 'string', enum: ['exec', 'app-server'], default: 'exec' },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          reasoning_summary: { type: 'string', enum: ['auto', 'concise', 'detailed', 'none'] },
          show_raw_reasoning: { type: 'boolean' },
          extra_config: { type: 'array', items: { type: 'string' } },
          wait_seconds: { type: 'number' },
          host_conversation_id: { type: 'string', description: 'Optional Antigravity main conversation ID (auto-populated for Trace UI scoping).' },
        },
      },
    },
    (args, callMeta) => jobManager.dispatchReview(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_manage',
      description:
        'Manage Codex job or batch lifecycle & worktrees: cancel, diff, apply, cleanup, plus live app-server controls (steer, interrupt, compact).',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['cancel', 'diff', 'apply', 'cleanup', 'steer', 'interrupt', 'compact'] },
          job_id: { type: 'string' },
          batch_id: { type: 'string', description: 'Optional batch_id for batch-wide cancel or cleanup.' },
          message: { type: 'string', description: 'Guidance message for action="steer" (requires backend="app-server").' },
          max_chars: { type: 'number', default: 20000 },
          review_note: { type: 'string', description: 'Concise code-review verdict required for action="apply".' },
          waive_flags: { type: 'array', items: { type: 'string' }, description: 'Optional blocking host_audit flag codes explicitly waived for action="apply".' },
          waive_reason: { type: 'string', description: 'Justification required when waive_flags is non-empty.' },
          reviewer_job_id: { type: 'string', description: 'Optional independent reviewer job_id satisfying strict review gate.' },
        },
      },
    },
    (args) => jobManager.manageJob(args),
  );

  server.registerTool(
    {
      name: 'codex_trace',
      description:
        'Non-black-box audit & replay tool: query historical Codex runs (history), view chronological steps (timeline), inspect verbatim raw JSONL events (event), full-text/regex search across all prompts/commands/outputs/handbacks (search), or read trace.md slices (audit).',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['history', 'timeline', 'event', 'search', 'audit'] },
          job_id: { type: 'string' },
          thread_id: { type: 'string' },
          cwd: { type: 'string' },
          status: { type: 'string' },
          since: { type: 'string' },
          categories: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['lifecycle', 'reasoning', 'command', 'file_change', 'mcp_tool', 'web_search', 'agent_message', 'plan', 'subagent', 'error', 'other'],
            },
          },
          since_seq: { type: 'number', default: 0 },
          seq: { type: 'number' },
          raw_line: { type: 'number' },
          query: { type: 'string' },
          regex: { type: 'boolean', default: false },
          scope: { type: 'string', enum: ['all', 'prompt', 'timeline', 'raw', 'handback'], default: 'all' },
          start_line: { type: 'number', default: 1 },
          end_line: { type: 'number', default: 200 },
          limit: { type: 'number', default: 30 },
        },
      },
    },
    (args) => jobManager.traceQuery(args),
  );

  server.registerTool(
    {
      name: 'codex_open_inspector',
      title: 'Codex Trace',
      description:
        'Open the interactive Codex Trace Inspector UI to watch live subagent conversations, thinking/reasoning process, tool calls, diffs, and live steering in the Antigravity side pane or full-page view.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Optional job_id to focus initially.' },
          thread_id: { type: 'string', description: 'Optional thread_id to focus initially.' },
          batch_id: { type: 'string', description: 'Optional batch_id to focus initially.' },
          scope: { type: 'string', enum: ['auto', 'current', 'all'], default: 'auto', description: 'Conversation scope: current main chat vs all chats.' },
          host_conversation_id: { type: 'string', description: 'Optional Antigravity main conversation ID.' },
        },
      },
      _meta: {
        ui: { resourceUri: INSPECTOR_APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Codex Trace', hideFloatingComposer: true },
            { type: 'global', title: 'Codex Runs' },
          ],
        },
      },
    },
    (args, callMeta) => jobManager.openInspector(args, callMeta),
  );

  const APP_ONLY_META = { ui: { visibility: ['app'] } };

  server.registerTool(
    {
      name: 'codex_ui_list_threads',
      description: 'App-only tool: list active and historical Codex threads for the Inspector UI.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', default: 60 },
          scope: { type: 'string', enum: ['current', 'all'], default: 'all' },
          host_conversation_id: { type: 'string' },
        },
      },
      _meta: APP_ONLY_META,
    },
    (args, callMeta) => jobManager.uiListThreads(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_ui_poll_stream',
      description: 'App-only tool: long-poll incremental live conversation, thinking deltas, and thread updates.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          thread_id: { type: 'string' },
          batch_id: { type: 'string' },
          view_mode: { type: 'string', enum: ['thread', 'turn'], default: 'thread' },
          scope: { type: 'string', enum: ['current', 'all'], default: 'all' },
          host_conversation_id: { type: 'string' },
          current_conversation_id: { type: 'string' },
          since_rev: { type: 'number', default: 0 },
          wait_ms: { type: 'number', default: 2500 },
          include_threads: { type: 'boolean', default: true },
        },
      },
      _meta: APP_ONLY_META,
    },
    (args, callMeta) => jobManager.uiPollStream(args, callMeta),
  );

  server.registerTool(
    {
      name: 'codex_ui_get_detail',
      description: 'App-only tool: lazy-load full prompt, event payload, git diff patch, stderr, or trace.md.',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        properties: {
          job_id: { type: 'string' },
          kind: { type: 'string', enum: ['event', 'prompt', 'diff', 'stderr', 'trace_md'], default: 'event' },
          seq: { type: 'number' },
          raw_line: { type: 'number' },
          max_chars: { type: 'number', default: 200000 },
        },
      },
      _meta: APP_ONLY_META,
    },
    (args) => jobManager.uiGetDetail(args),
  );

  server.registerTool(
    {
      name: 'codex_ui_control',
      description: 'App-only tool: send live steer, interrupt, cancel, cancel_batch, or compact actions from the Inspector UI.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['steer', 'interrupt', 'cancel', 'cancel_batch', 'compact'] },
          job_id: { type: 'string' },
          batch_id: { type: 'string' },
          message: { type: 'string' },
        },
      },
      _meta: APP_ONLY_META,
    },
    (args) => jobManager.uiControl(args),
  );
}
