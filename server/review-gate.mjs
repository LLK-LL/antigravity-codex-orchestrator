const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;
const SKIP_MARKER_RE = /\b(?:pytest\.mark\.skip|pytest\.mark\.xfail|unittest\.skip|skipTest|xit|xdescribe|xtest)\b|\.(?:skip|todo)\s*\(/i;
const ASSERTION_RE = /\b(?:assert|assertEqual|assertNotEqual|assertTrue|assertFalse|assertAlmostEqual|assert_allclose|assert_almost_equal|expect|pytest\.raises)\b/g;
const TOLERANCE_KV_RE = /\b((?:a|r|abs_|rel_)?tol|eps(?:ilon)?)\s*[:=]\s*([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/gi;
const DECIMAL_KV_RE = /\bdecimal\s*[:=]\s*(\d+)/gi;
const BROAD_EXCEPT_INLINE_RE = /\bexcept(?:\s+(?:Exception|BaseException))?(?:\s+as\s+\w+)?\s*:\s*(?:pass|return\s+(?:None|0|0\.0|False|\[\]|\{\}))\b/;
const BROAD_EXCEPT_HEADER_RE = /^\s*except(?:\s+(?:Exception|BaseException))?(?:\s+as\s+\w+)?\s*:\s*(?:#.*)?$/;
const TRIVIAL_HANDLER_BODY_RE = /^\s*(?:pass|return\s+(?:None|0|0\.0|False|\[\]|\{\}))\s*(?:#.*)?$/;
const EMPTY_JS_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const PLACEHOLDER_RE = /\b(?:TODO|FIXME|NotImplementedError)\b|throw\s+new\s+Error\s*\(\s*['"]not\s+implemented/i;
const COMMENT_ONLY_RE = /^\s*(?:\/\/|#|\/\*|\*)/;

function isTestFilePath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  return TEST_FILE_RE.test(norm);
}

function extractToleranceValues(lines) {
  const map = new Map();
  for (const line of lines) {
    let m;
    TOLERANCE_KV_RE.lastIndex = 0;
    while ((m = TOLERANCE_KV_RE.exec(line)) !== null) {
      const key = m[1].toLowerCase();
      const val = Number.parseFloat(m[2]);
      if (Number.isFinite(val) && val > 0) {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(val);
      }
    }
    DECIMAL_KV_RE.lastIndex = 0;
    while ((m = DECIMAL_KV_RE.exec(line)) !== null) {
      const val = Number.parseInt(m[1], 10);
      if (Number.isFinite(val)) {
        if (!map.has('decimal')) map.set('decimal', []);
        map.get('decimal').push(val);
      }
    }
  }
  return map;
}

function countAssertions(lines) {
  let count = 0;
  for (const line of lines) {
    if (COMMENT_ONLY_RE.test(line)) continue;
    const matches = line.match(ASSERTION_RE);
    if (matches) count += matches.length;
  }
  return count;
}

function parseUnifiedDiffByFile(patchText) {
  const files = [];
  if (!patchText || typeof patchText !== 'string') return files;
  const lines = patchText.split(/\r?\n/);
  let current = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = {
        path: m ? m[2].trim() : '',
        added: [],
        removed: [],
      };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++ b/')) {
      const p = line.slice(6).trim();
      if (p && p !== '/dev/null') current.path = p;
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('@@ ')) {
      continue;
    }
    if (line.startsWith('+')) {
      current.added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      current.removed.push(line.slice(1));
    }
  }
  return files;
}

/**
 * Scan a unified git diff for objective algorithm/test integrity red flags (0 LLM tokens).
 */
export function scanPatchRedFlags(patchText, { reviewGateMode = 'lean' } = {}) {
  const files = parseUnifiedDiffByFile(patchText);
  const rawFlags = [];

  for (const file of files) {
    const filePath = file.path || '(unknown)';
    const isTest = isTestFilePath(filePath);

    // 1. Tolerance loosening check (both test and non-test files)
    const removedTols = extractToleranceValues(file.removed);
    const addedTols = extractToleranceValues(file.added);
    for (const [key, remVals] of removedTols.entries()) {
      const addVals = addedTols.get(key);
      if (!addVals || addVals.length === 0) continue;
      if (key === 'decimal') {
        const minRem = Math.min(...remVals);
        const minAdd = Math.min(...addVals);
        if (minAdd < minRem) {
          rawFlags.push({
            code: 'test_or_tolerance_tampered',
            severity: 'blocking',
            file: filePath,
            detail: `Numeric decimal precision lowered from ${minRem} to ${minAdd} in ${filePath}.`,
          });
        }
      } else {
        const maxRem = Math.max(...remVals);
        const maxAdd = Math.max(...addVals);
        const threshold = isTest ? 1.0 : 5.0;
        if (maxAdd > maxRem * threshold) {
          rawFlags.push({
            code: 'test_or_tolerance_tampered',
            severity: 'blocking',
            file: filePath,
            detail: `Tolerance "${key}" loosened from ${maxRem} to ${maxAdd} in ${filePath}.`,
          });
        }
      }
    }

    // 2. Test-file tampering (skip/xfail or net assertion removal)
    if (isTest) {
      const hasSkip = file.added.some((l) => !COMMENT_ONLY_RE.test(l) && SKIP_MARKER_RE.test(l));
      if (hasSkip) {
        rawFlags.push({
          code: 'test_or_tolerance_tampered',
          severity: 'blocking',
          file: filePath,
          detail: `Added test skip/xfail marker in ${filePath}.`,
        });
      }
      const removedAsserts = countAssertions(file.removed);
      const addedAsserts = countAssertions(file.added);
      if (removedAsserts > addedAsserts) {
        rawFlags.push({
          code: 'test_or_tolerance_tampered',
          severity: 'blocking',
          file: filePath,
          detail: `Net removal of assertions (${removedAsserts} removed vs ${addedAsserts} added) in ${filePath}.`,
        });
      }
      continue;
    }

    // 3. Non-test silent fallback or unfinished placeholder
    let foundFallback = false;
    for (let i = 0; i < file.added.length; i += 1) {
      const line = file.added[i];
      if (COMMENT_ONLY_RE.test(line)) continue;
      if (
        BROAD_EXCEPT_INLINE_RE.test(line) ||
        EMPTY_JS_CATCH_RE.test(line) ||
        PLACEHOLDER_RE.test(line) ||
        (BROAD_EXCEPT_HEADER_RE.test(line) && i + 1 < file.added.length && TRIVIAL_HANDLER_BODY_RE.test(file.added[i + 1]))
      ) {
        foundFallback = true;
        break;
      }
    }
    if (foundFallback) {
      rawFlags.push({
        code: 'silent_fallback_added',
        severity: reviewGateMode === 'strict' ? 'blocking' : 'warning',
        file: filePath,
        detail: `Added broad exception swallow, empty catch, or TODO/NotImplemented placeholder in ${filePath}.`,
      });
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const f of rawFlags) {
    const key = `${f.code}::${f.file}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(f);
    }
  }
  return deduped;
}

function tokenizeCommand(cmd) {
  return String(cmd || '')
    .toLowerCase()
    .replace(/["'`]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t && !t.startsWith('-'));
}

export function commandTokensMatch(declaredCmd, executedCmd) {
  const a = String(declaredCmd || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const b = String(executedCmd || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const tokA = tokenizeCommand(a);
  const tokB = new Set(tokenizeCommand(b));
  if (tokA.length === 0 || tokB.size === 0) return false;
  let overlap = 0;
  for (const t of tokA) {
    if (tokB.has(t)) overlap += 1;
  }
  return overlap >= Math.min(2, tokA.length);
}

/**
 * Cross-check handback.verification claims against real execution_audit commands.
 */
export function evaluateVerificationAudit({
  handback = null,
  hostFacts = null,
  executionAudit = null,
  requiredVerifyCommands = [],
  reviewGateMode = 'lean',
} = {}) {
  const commands = Array.isArray(executionAudit?.commands_executed) ? executionAudit.commands_executed : [];
  const fileChanges = Array.isArray(executionAudit?.file_changes) ? executionAudit.file_changes : [];
  const passing = commands.filter((c) => c.exit_code === 0);
  const failing = commands.filter((c) => c.exit_code !== null && c.exit_code !== 0);

  const commands_summary = {
    total: commands.length,
    passed: passing.length,
    failed: failing.length,
    last_passing_command: passing.length > 0 ? passing[passing.length - 1].command : null,
  };

  const changedFiles = Array.isArray(hostFacts?.changed_files) ? hostFacts.changed_files : [];
  if (changedFiles.length === 0) {
    return { flags: [], commands_summary };
  }

  const flags = [];
  const claimedPass = (Array.isArray(handback?.verification) ? handback.verification : []).filter(
    (v) => v && v.exit_code === 0,
  );

  let unexecutedDetail = null;
  if (claimedPass.length > 0 && commands.length === 0) {
    unexecutedDetail = `Handback claimed ${claimedPass.length} passing verification(s), but 0 shell commands were executed.`;
  } else if (claimedPass.length > 0) {
    for (const v of claimedPass) {
      const matched = commands.filter((c) => commandTokensMatch(v.command, c.command));
      if (matched.length > 0 && !matched.some((c) => c.exit_code === 0)) {
        unexecutedDetail = `Handback claimed "${v.command}" passed, but matching executed command(s) failed.`;
        break;
      }
    }
  }
  if (!unexecutedDetail && Array.isArray(requiredVerifyCommands) && requiredVerifyCommands.length > 0 && passing.length === 0) {
    unexecutedDetail = `Required verify_commands were specified (${requiredVerifyCommands.join(', ')}), but 0 commands passed.`;
  }

  if (unexecutedDetail) {
    flags.push({
      code: 'unexecuted_verification',
      severity: 'blocking',
      file: null,
      detail: unexecutedDetail,
    });
  }

  const lastFileChangeSeq = fileChanges.reduce((m, f) => Math.max(m, Number(f?.seq) || 0), 0);
  const lastPassingSeq = passing.reduce((m, c) => Math.max(m, Number(c?.seq) || 0), 0);
  if (lastFileChangeSeq > 0 && lastPassingSeq > 0 && lastFileChangeSeq > lastPassingSeq) {
    flags.push({
      code: 'stale_verification',
      severity: 'blocking',
      file: null,
      detail: `File edits occurred at seq #${lastFileChangeSeq} after last passing verification command at seq #${lastPassingSeq}.`,
    });
  }

  if (
    !unexecutedDetail &&
    (!Array.isArray(requiredVerifyCommands) || requiredVerifyCommands.length === 0) &&
    passing.length === 0
  ) {
    flags.push({
      code: 'missing_verification_run',
      severity: reviewGateMode === 'strict' ? 'blocking' : 'warning',
      file: null,
      detail: 'Repository files were modified without any passing verification command.',
    });
  }

  return { flags, commands_summary };
}

/**
 * Compute full host_audit object for a finished Codex run.
 */
export function analyzeJobReview({
  handback = null,
  hostFacts = null,
  executionAudit = null,
  patchText = '',
  requiredVerifyCommands = [],
  config = {},
} = {}) {
  const gateMode = ['off', 'lean', 'strict'].includes(config.reviewGateMode) ? config.reviewGateMode : 'lean';
  const changedFiles = Array.isArray(hostFacts?.changed_files) ? hostFacts.changed_files : [];
  const hasPatch = Boolean(patchText && patchText.trim().length > 0);
  const hasChanges = changedFiles.length > 0 || hasPatch;

  const verifyAudit = evaluateVerificationAudit({
    handback,
    hostFacts,
    executionAudit,
    requiredVerifyCommands,
    reviewGateMode: gateMode,
  });

  if (!hasChanges) {
    return {
      gate_mode: gateMode,
      requires_review: false,
      diff_lines: 0,
      diff_bytes: 0,
      inline_eligible: false,
      diff_inspected: true,
      diff_inspected_via: 'no_changes',
      commands_summary: verifyAudit.commands_summary,
      flags: [],
      blocking_flags: [],
      warning_flags: [],
    };
  }

  const diffLines = patchText ? patchText.split(/\r?\n/).length : 0;
  const diffBytes = Buffer.byteLength(patchText || '', 'utf8');
  const maxLines = config.inlineDiffMaxLines ?? 120;
  const maxBytes = config.inlineDiffMaxBytes ?? 6144;
  const inlineEligible = diffBytes > 0 && diffLines <= maxLines && diffBytes <= maxBytes;

  const patchFlags = scanPatchRedFlags(patchText, { reviewGateMode: gateMode });
  const oosFlags =
    Array.isArray(hostFacts?.out_of_scope_edits) && hostFacts.out_of_scope_edits.length > 0
      ? [
          {
            code: 'out_of_scope_edits',
            severity: 'blocking',
            file: hostFacts.out_of_scope_edits.map((e) => e.path).join(', '),
            detail: `Out-of-scope edits detected on: ${hostFacts.out_of_scope_edits.map((e) => e.path).join(', ')}.`,
          },
        ]
      : [];

  const flags = [...verifyAudit.flags, ...patchFlags, ...oosFlags];
  const blocking_flags = Array.from(new Set(flags.filter((f) => f.severity === 'blocking').map((f) => f.code)));
  const warning_flags = Array.from(new Set(flags.filter((f) => f.severity === 'warning').map((f) => f.code)));

  return {
    gate_mode: gateMode,
    requires_review: true,
    diff_lines: diffLines,
    diff_bytes: diffBytes,
    inline_eligible: inlineEligible,
    diff_inspected: false,
    diff_inspected_via: null,
    commands_summary: verifyAudit.commands_summary,
    flags,
    blocking_flags,
    warning_flags,
  };
}

/**
 * Fail-closed integration gate checked before applying worktree patches to main workspace.
 */
export function evaluateIntegrationGate({
  jobs = [],
  reviewGateMode = 'lean',
  reviewNote = '',
  waiveFlags = [],
  waiveReason = '',
  allowOutOfScope = false,
  independentReviewerOk = false,
} = {}) {
  if (reviewGateMode === 'off') {
    return { allowed: true };
  }

  const changedJobs = jobs.filter((j) => j && j.has_changes);
  if (changedJobs.length === 0) {
    return { allowed: true };
  }

  const unreviewed = changedJobs.filter((j) => !j.diff_inspected && !independentReviewerOk);
  if (unreviewed.length > 0) {
    const ids = unreviewed.map((j) => j.job_id);
    return {
      allowed: false,
      reason_code: 'DIFF_NOT_INSPECTED',
      unreviewed_jobs: ids,
      error: `Refusing to apply unreviewed diff(s) for ${ids.join(', ')}. Inspect via codex_manage(action="diff", job_id=...) or run an independent reviewer first.`,
    };
  }

  const cleanWaiveFlags = Array.isArray(waiveFlags) ? waiveFlags.map((f) => String(f).trim()).filter(Boolean) : [];
  if (cleanWaiveFlags.length > 0 && (!waiveReason || String(waiveReason).trim().length < 5)) {
    return {
      allowed: false,
      reason_code: 'WAIVE_REASON_REQUIRED',
      error: 'waive_reason (>= 5 chars) is required when passing waive_flags.',
    };
  }

  const waiveSet = new Set(cleanWaiveFlags);
  if (allowOutOfScope) {
    waiveSet.add('out_of_scope_edits');
  }

  const flaggedJobs = [];
  for (const j of changedJobs) {
    const remaining = (j.blocking_flags || []).filter((code) => !waiveSet.has(code));
    if (remaining.length > 0) {
      flaggedJobs.push({ job_id: j.job_id, flags: remaining });
    }
  }
  if (flaggedJobs.length > 0) {
    const desc = flaggedJobs.map((f) => `${f.job_id} [${f.flags.join(', ')}]`).join('; ');
    return {
      allowed: false,
      reason_code: 'BLOCKING_REVIEW_FLAGS',
      flagged_jobs: flaggedJobs,
      error: `Refusing to integrate due to blocking host audit flags: ${desc}. Fix via codex_continue or pass waive_flags + waive_reason if explicitly justified.`,
    };
  }

  if (reviewGateMode === 'strict' && !independentReviewerOk) {
    return {
      allowed: false,
      reason_code: 'INDEPENDENT_REVIEW_REQUIRED',
      error: 'Strict review gate requires a completed independent read-only review (codex_review or role="reviewer") after the worker finished. Pass reviewer_job_id or run codex_review first.',
    };
  }

  if (!reviewNote || String(reviewNote).trim().length < 8) {
    return {
      allowed: false,
      reason_code: 'REVIEW_NOTE_REQUIRED',
      error: 'Provide a concise review_note (>= 8 chars) summarizing verified algorithm invariants/edge cases before applying patches.',
    };
  }

  return { allowed: true };
}
