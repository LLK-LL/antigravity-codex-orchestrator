function formatList(items, fallback = '- (none specified)') {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  return items.map((item, idx) => `${idx + 1}. ${item}`).join('\n');
}

function formatBulletList(items, fallback = '- (none)') {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  return items.map((item) => `- \`${item}\``).join('\n');
}

export function buildOrchestratorPrompt(params) {
  const {
    goal,
    context = '',
    plan_steps = [],
    owned_paths = [],
    readonly_paths = [],
    verify_commands = [],
    pitfalls = [],
    replan_if = [],
    cwd,
    workspace_mode = 'inherit',
  } = params;

  const sections = [
    '# Execution Contract (Antigravity Orchestrator -> Codex Executor)',
    '',
    'You are an **Executor subagent** dispatched by the Antigravity Orchestrator.',
    'Follow this plan strictly. Do NOT improvise past the boundary rules or silently change architecture.',
    '',
    '## 1. Goal',
    goal,
  ];

  if (context && context.trim()) {
    sections.push('', '## 2. Context', context.trim());
  }

  sections.push(
    '',
    '## 3. Workspace & Ownership Boundaries',
    `- Working Root (Antigravity active workspace): \`${cwd}\``,
    '- Stay strictly inside this working root; do NOT cd into or edit unrelated repositories.',
    `- Workspace Mode: \`${workspace_mode}\``,
    '- **Owned Paths (you may create/edit ONLY these)**:',
    formatBulletList(owned_paths, '- (no strict whitelist provided — keep changes minimal and strictly scoped to the goal)'),
    '- **Read-Only / Off-Limits Paths (DO NOT modify)**:',
    formatBulletList(readonly_paths, '- (none)'),
    '',
    '## 4. Plan Steps',
    formatList(plan_steps, '1. Inspect relevant files and implement the requested goal cleanly.'),
    '',
    '## 5. Required Verification Commands',
    'You MUST actually run these commands (when applicable) and report exact exit codes and summaries:',
    formatBulletList(verify_commands, '- (run relevant targeted tests or syntax checks for your changes)'),
  );

  if (Array.isArray(pitfalls) && pitfalls.length > 0) {
    sections.push('', '## 6. Known Pitfalls & Constraints', formatList(pitfalls));
  }

  sections.push(
    '',
    '## 7. Re-plan Triggers (`replan_if`)',
    'If ANY of the following occurs, **STOP immediately** instead of guessing or making unapproved edits. Set `status` to `"replan_required"`, set `replan_trigger_hit` to the triggered condition, and ask the Orchestrator in `questions_for_orchestrator`:',
    formatList(
      replan_if,
      '1. Requirements conflict with existing codebase invariants or require editing read-only/shared interfaces outside your owned paths.'
    ),
    '',
    '## 8. Final Output Requirement',
    'Your final response MUST strictly match the provided JSON output schema (`status`, `summary`, `completed_steps`, `remaining_steps`, `files_changed`, `verification`, `replan_trigger_hit`, `questions_for_orchestrator`, `pitfalls_discovered`).',
  );

  return sections.join('\n');
}

export function buildContinuePrompt(params) {
  const {
    review_feedback,
    plan_steps = [],
    owned_paths = [],
    readonly_paths = [],
    verify_commands = [],
    replan_if = [],
  } = params;

  const sections = [
    '# Orchestrator Review & Follow-up Turn',
    '',
    '## Review Feedback / Next Instructions',
    review_feedback,
  ];

  if (Array.isArray(plan_steps) && plan_steps.length > 0) {
    sections.push('', '## Updated Plan Steps', formatList(plan_steps));
  }
  if (Array.isArray(owned_paths) && owned_paths.length > 0) {
    sections.push('', '## Updated Owned Paths', formatBulletList(owned_paths));
  }
  if (Array.isArray(readonly_paths) && readonly_paths.length > 0) {
    sections.push('', '## Read-Only Paths', formatBulletList(readonly_paths));
  }
  if (Array.isArray(verify_commands) && verify_commands.length > 0) {
    sections.push('', '## Verification Commands', formatBulletList(verify_commands));
  }
  if (Array.isArray(replan_if) && replan_if.length > 0) {
    sections.push('', '## Re-plan Triggers', formatList(replan_if));
  }

  sections.push(
    '',
    'Respond with the same strict JSON handback schema at the end of this turn.',
  );

  return sections.join('\n');
}
