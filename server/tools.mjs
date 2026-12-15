export function registerCodexTools(server, jobManager) {
  server.registerTool(
    {
      name: 'codex_run',
      description:
        "[Explicit /codex-orchestrator turn only: do NOT call automatically on follow-up turns unless the user's latest message explicitly invoked /codex-orchestrator or asked for Codex.] Dispatch a Codex CLI subagent with a structured Orchestrator Plan (goal, plan_steps, owned_paths, readonly_paths, verify_commands, replan_if). Defaults to Lean Subagent Mode (lean_mode: true, strips unrelated skills/plugins/MCPs) and supports inherit or isolated git worktree workspaces, exec or app-server backend, and full trace persistence.",
      inputSchema: {
        type: 'object',
        required: ['cwd', 'goal'],
        properties: {
          cwd: { type: 'string', description: "Absolute path of Antigravity's current active workspace directory (or auto-resolved from MCP roots/list if omitted)." },
          goal: { type: 'string', description: 'High-level goal for this Codex subagent.' },
          context: { type: 'string', description: 'Relevant background context or interface contracts.' },
          plan_steps: { type: 'array', items: { type: 'string' }, description: 'Ordered execution steps.' },
          owned_paths: { type: 'array', items: { type: 'string' }, description: 'Files/globs Codex is allowed to modify.' },
          readonly_paths: { type: 'array', items: { type: 'string' }, description: 'Files/globs Codex must NOT modify.' },
          verify_commands: { type: 'array', items: { type: 'string' }, description: 'Commands Codex must run to verify its work.' },
          pitfalls: { type: 'array', items: { type: 'string' }, description: 'Known pitfalls or constraints.' },
          replan_if: { type: 'array', items: { type: 'string' }, description: 'Conditions where Codex must stop and hand back for re-planning.' },
          workspace_mode: { type: 'string', enum: ['inherit', 'worktree'], default: 'inherit' },
          base_ref: { type: 'string', description: 'Git ref for worktree base (default HEAD).' },
          sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'], default: 'workspace-write' },
          approve_for_me: { type: 'boolean', default: true },
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string', description: 'Override model_provider (e.g. "custom", "OpenAI").' },
          profile: { type: 'string', description: 'Optional Codex config profile (-p).' },
          lean_mode: { type: 'boolean', default: true, description: 'Use isolated lean CODEX_HOME stripping unrelated skills/plugins/MCPs (default true).' },
          backend: { type: 'string', enum: ['exec', 'app-server'], default: 'exec', description: 'Execution backend (exec default; app-server enables live steer/interrupt/compact).' },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          extra_config: { type: 'array', items: { type: 'string' }, description: 'Extra -c key=value overrides.' },
          wait_seconds: { type: 'number', description: 'Seconds to wait before returning running status (default 240; prefer blocking wait for single tasks, set 0 only for parallel multi-worktree fan-out).' },
        },
      },
    },
    (args) => jobManager.dispatchRun(args),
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
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string' },
          profile: { type: 'string' },
          lean_mode: { type: 'boolean' },
          backend: { type: 'string', enum: ['exec', 'app-server'] },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          extra_config: { type: 'array', items: { type: 'string' } },
          wait_seconds: { type: 'number' },
        },
      },
    },
    (args) => jobManager.dispatchContinue(args),
  );

  server.registerTool(
    {
      name: 'codex_wait',
      description: 'Wait for one or more async Codex jobs to complete (mode: any | all) without hitting MCP call timeouts.',
      inputSchema: {
        type: 'object',
        required: ['job_ids'],
        properties: {
          job_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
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
      description: 'Check active Codex jobs, live progress, recent events, and recent run history.',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'Optional specific job_id to inspect.' },
          include_recent_events: { type: 'number', default: 10 },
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
          skip_git_repo_check: { type: 'boolean' },
          model: { type: 'string' },
          provider: { type: 'string' },
          profile: { type: 'string' },
          lean_mode: { type: 'boolean' },
          backend: { type: 'string', enum: ['exec', 'app-server'] },
          reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
          extra_config: { type: 'array', items: { type: 'string' } },
          wait_seconds: { type: 'number' },
        },
      },
    },
    (args) => jobManager.dispatchFork(args),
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
          extra_config: { type: 'array', items: { type: 'string' } },
          wait_seconds: { type: 'number' },
        },
      },
    },
    (args) => jobManager.dispatchReview(args),
  );

  server.registerTool(
    {
      name: 'codex_manage',
      description:
        'Manage Codex job lifecycle & worktrees: cancel, diff, apply, cleanup, plus live app-server controls (steer, interrupt, compact).',
      inputSchema: {
        type: 'object',
        required: ['action', 'job_id'],
        properties: {
          action: { type: 'string', enum: ['cancel', 'diff', 'apply', 'cleanup', 'steer', 'interrupt', 'compact'] },
          job_id: { type: 'string' },
          message: { type: 'string', description: 'Guidance message for action="steer" (requires backend="app-server").' },
          max_chars: { type: 'number', default: 20000 },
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
              enum: ['lifecycle', 'reasoning', 'command', 'file_change', 'mcp_tool', 'web_search', 'agent_message', 'plan', 'error', 'other'],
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
}
