function formatList(items, fallback = '- (none specified)') {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  return items
    .map((item, idx) => `${idx + 1}. ${String(item).replace(/^\s*\d+[.)、]\s+/, '').trim()}`)
    .join('\n');
}

function formatBulletList(items, fallback = '- (none)') {
  if (!Array.isArray(items) || items.length === 0) return fallback;
  return items.map((item) => `- \`${item}\``).join('\n');
}

const ROLE_CONTRACT_FRAMING = {
  explorer: {
    title: '# Reconnaissance Contract (Antigravity Orchestrator -> Codex Explorer)',
    intro:
      'You are a **read-only Explorer subagent** dispatched by the Antigravity Orchestrator.\n' +
      'Map exact file paths, line ranges, symbol names, entry points, and architectural boundaries.\n' +
      'Strictly read-only: DO NOT create, modify, or delete any repository file. Keep `summary` dense and structured.',
  },
  auditor: {
    title: '# Audit & Investigation Contract (Antigravity Orchestrator -> Codex Auditor)',
    intro:
      'You are a **read-only Auditor subagent** dispatched by the Antigravity Orchestrator.\n' +
      'Perform a deep investigation of the assigned subsystem or hypothesis. Cite exact `file:line` evidence (both supporting and falsifying).\n' +
      'Strictly read-only: DO NOT modify repository files.',
  },
  reviewer: {
    title: '# Code Review Contract (Antigravity Orchestrator -> Codex Reviewer)',
    intro:
      'You are a **read-only Adversarial Reviewer subagent** dispatched by the Antigravity Orchestrator.\n' +
      'Report ONLY high-confidence `Blocker` and `Major` defects (omit style nits). Cite exact `file:line`, a concrete failing counterexample/input, and a minimal fix.\n' +
      'End `summary` with `VERDICT: APPROVE` or `VERDICT: REQUEST_CHANGES`. Strictly read-only: DO NOT modify repository files.',
  },
  verifier: {
    title: '# Verification Contract (Antigravity Orchestrator -> Codex Verifier)',
    intro:
      'You are a **Verification Runner subagent** dispatched by the Antigravity Orchestrator.\n' +
      'Run the required build/test/lint commands and report exact exit codes and failing output excerpts.\n' +
      'Do NOT modify repository source files (`owned_paths: []`).',
  },
  worker: {
    title: '# Execution Contract (Antigravity Orchestrator -> Codex Executor)',
    intro:
      'You are an **Executor subagent** dispatched by the Antigravity Orchestrator.\n' +
      'Follow this plan strictly. Do NOT improvise past the boundary rules or silently change architecture.\n' +
      'Integrity rules: (1) NEVER loosen numeric tolerances, delete assertions, or skip tests; (2) NEVER hide failures behind silent `except/catch` fallbacks; (3) ALWAYS re-run verification commands after your final edit.',
  },
};

function formatUpstreamHandbacks(upstreamHandbacks = [], { blindWorkerSummary = false } = {}) {
  const lines = [];
  for (const up of upstreamHandbacks) {
    const label = up.worker_name || up.id || up.job_id || 'upstream';
    lines.push(`### Upstream: \`${label}\` (role=${up.role || 'worker'}, status=${up.status || 'completed'})`);
    if (up.summary && !(blindWorkerSummary && (up.role || 'worker') === 'worker')) {
      lines.push(String(up.summary).trim());
    }
    if (Array.isArray(up.files_changed) && up.files_changed.length > 0) {
      const filesPreview = up.files_changed
        .slice(0, 20)
        .map((f) => (typeof f === 'string' ? f : `${f.action || 'modified'}:${f.path}`))
        .join(', ');
      lines.push(`- Files touched/referenced: ${filesPreview}`);
    }
    if (Array.isArray(up.pitfalls_discovered) && up.pitfalls_discovered.length > 0) {
      lines.push(`- Pitfalls discovered: ${up.pitfalls_discovered.join(' | ')}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

export function buildOrchestratorPrompt(params) {
  const {
    goal,
    context = '',
    plan_steps = [],
    owned_paths,
    readonly_paths = [],
    verify_commands = [],
    pitfalls = [],
    replan_if = [],
    cwd,
    workspace_mode = 'inherit',
    role = 'worker',
    worker_name = null,
    batch_id = null,
    batch_title = null,
    upstream_handbacks = [],
    sibling_owned_paths = [],
  } = params;

  const framing = ROLE_CONTRACT_FRAMING[role] || ROLE_CONTRACT_FRAMING.worker;

  const isReadOnlyRepo =
    (Array.isArray(owned_paths) && owned_paths.length === 0) ||
    (Array.isArray(readonly_paths) && readonly_paths.some((p) => p === '**' || p === '**/*'));

  const ownedSection =
    Array.isArray(owned_paths) && owned_paths.length > 0
      ? formatBulletList(owned_paths)
      : isReadOnlyRepo
        ? '- (NONE — strictly read-only in this repository; do NOT create, modify, or delete any file under the working root)'
        : '- (no strict whitelist provided — keep changes minimal and strictly scoped to the goal)';

  const sections = [
    framing.title,
    '',
    framing.intro,
  ];

  if (worker_name || batch_id) {
    const idParts = [];
    if (worker_name) idParts.push(`Worker: \`${worker_name}\``);
    if (role) idParts.push(`Role: \`${role}\``);
    if (batch_id) idParts.push(`Batch: \`${batch_id}\`${batch_title ? ` (${batch_title})` : ''}`);
    sections.push('', `> ${idParts.join(' · ')}`);
  }

  sections.push(
    '',
    '## 1. Goal',
    goal,
  );

  if (context && context.trim()) {
    sections.push('', '## 2. Context', context.trim());
  }

  if (Array.isArray(upstream_handbacks) && upstream_handbacks.length > 0) {
    sections.push(
      '',
      '## Upstream Wave Results (Dependencies)',
      formatUpstreamHandbacks(upstream_handbacks, { blindWorkerSummary: role === 'reviewer' }),
    );
  }

  sections.push(
    '',
    '## 3. Workspace & Ownership Boundaries',
    `- Working Root (Antigravity active workspace): \`${cwd}\``,
    '- Treat this working root as your primary repository; do NOT edit unrelated repositories (only access external paths or scratch directories explicitly named in Goal/Context/Pitfalls).',
    `- Workspace Mode: \`${workspace_mode}\``,
    '- **Owned Paths (you may create/edit ONLY these)**:',
    ownedSection,
    '- **Read-Only / Off-Limits Paths (DO NOT modify)**:',
    formatBulletList(readonly_paths, '- (none)'),
  );

  if (Array.isArray(sibling_owned_paths) && sibling_owned_paths.length > 0) {
    sections.push(
      '- **Parallel Sibling Boundaries (owned by concurrent workers — DO NOT touch)**:',
      formatBulletList(sibling_owned_paths),
    );
  }

  sections.push(
    '',
    '## 4. Plan Steps',
    formatList(plan_steps, '1. Inspect relevant files and fulfill the assigned goal cleanly.'),
    '',
    '### Visual / Plot Artifact Convention',
    '- If the task asks you to convert images, render plots, or prepare visual comparisons for the Orchestrator, output at most 1–2 downscaled (<=1600px wide), clearly labeled composite contact-sheet PNGs into the requested scratch/temp path (never cluttering the repo) and report their exact absolute paths in `summary`.',
    '',
    '## 5. Required Verification Commands',
    'You MUST actually run these commands (when applicable) and report exact exit codes and summaries:',
    formatBulletList(
      verify_commands,
      role === 'explorer' || role === 'auditor' || role === 'reviewer'
        ? '- (read-only role: no build/test edits required unless explicitly listed above)'
        : '- (run relevant targeted tests or syntax checks for your changes)',
    ),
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
