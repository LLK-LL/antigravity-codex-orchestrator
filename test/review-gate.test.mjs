import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanPatchRedFlags, evaluateVerificationAudit, analyzeJobReview, evaluateIntegrationGate } from '../server/review-gate.mjs';
import { JobManager } from '../server/job-manager.mjs';
import { buildOrchestratorPrompt } from '../server/prompt-builder.mjs';
import { handleHookEvent } from '../hooks/orchestrator-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = path.join(__dirname, 'mock-batch-codex.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo() {
  const repo = makeTempDir('codex-rg-repo-');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'README.md'), 'initial\n', 'utf8');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'algo.py'), 'def step(x):\n    return x\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'init');
  return { repo, git };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('review-gate unit checks (0-token host audit)', () => {
  it('detects test tampering, tolerance loosening, and silent fallbacks in unified diffs', () => {
    const patch = [
      'diff --git a/tests/test_solver.py b/tests/test_solver.py',
      '--- a/tests/test_solver.py',
      '+++ b/tests/test_solver.py',
      '@@ -1,4 +1,4 @@',
      '-    assert_allclose(out, ref, rtol=1e-6)',
      '-    assert out.shape == (4, 4)',
      '+    @pytest.mark.skip(reason="flaky")',
      '+    assert_allclose(out, ref, rtol=1e-2)',
      'diff --git a/src/solver.py b/src/solver.py',
      '--- a/src/solver.py',
      '+++ b/src/solver.py',
      '@@ -1,2 +1,6 @@',
      ' def solve(a):',
      '+    try:',
      '+        return a',
      '+    except Exception:',
      '+        return None',
      '',
    ].join('\n');

    const leanFlags = scanPatchRedFlags(patch, { reviewGateMode: 'lean' });
    assert.ok(leanFlags.some((f) => f.code === 'test_or_tolerance_tampered' && f.severity === 'blocking'));
    assert.ok(leanFlags.some((f) => f.code === 'silent_fallback_added' && f.severity === 'warning'));

    const strictFlags = scanPatchRedFlags(patch, { reviewGateMode: 'strict' });
    assert.ok(strictFlags.some((f) => f.code === 'silent_fallback_added' && f.severity === 'blocking'));
  });

  it('detects unexecuted_verification and stale_verification from execution_audit', () => {
    const fakeAudit = evaluateVerificationAudit({
      handback: { verification: [{ command: 'pytest', exit_code: 0, summary: 'ok' }] },
      hostFacts: { changed_files: ['src/algo.py'] },
      executionAudit: { commands_executed: [], file_changes: [{ seq: 2, files: [] }] },
    });
    assert.ok(fakeAudit.flags.some((f) => f.code === 'unexecuted_verification' && f.severity === 'blocking'));

    const staleAudit = evaluateVerificationAudit({
      handback: { verification: [{ command: 'pytest', exit_code: 0, summary: 'ok' }] },
      hostFacts: { changed_files: ['src/algo.py'] },
      executionAudit: {
        commands_executed: [{ seq: 2, command: 'pytest', exit_code: 0, status: 'completed' }],
        file_changes: [{ seq: 5, files: [{ path: 'src/algo.py', kind: 'update' }] }],
      },
    });
    assert.ok(staleAudit.flags.some((f) => f.code === 'stale_verification' && f.severity === 'blocking'));
  });

  it('enforces evaluateIntegrationGate order and rules', () => {
    const uninspected = evaluateIntegrationGate({
      jobs: [{ job_id: 'j1', has_changes: true, diff_inspected: false, blocking_flags: [] }],
      reviewGateMode: 'lean',
      reviewNote: 'Checked invariants',
    });
    assert.equal(uninspected.allowed, false);
    assert.equal(uninspected.reason_code, 'DIFF_NOT_INSPECTED');

    const blockedFlag = evaluateIntegrationGate({
      jobs: [{ job_id: 'j1', has_changes: true, diff_inspected: true, blocking_flags: ['stale_verification'] }],
      reviewGateMode: 'lean',
      reviewNote: 'Checked invariants',
    });
    assert.equal(blockedFlag.allowed, false);
    assert.equal(blockedFlag.reason_code, 'BLOCKING_REVIEW_FLAGS');

    const waivedOk = evaluateIntegrationGate({
      jobs: [{ job_id: 'j1', has_changes: true, diff_inspected: true, blocking_flags: ['stale_verification'] }],
      reviewGateMode: 'lean',
      reviewNote: 'Checked invariants and verified manually',
      waiveFlags: ['stale_verification'],
      waiveReason: 'Ran pytest manually in host workspace after review',
    });
    assert.equal(waivedOk.allowed, true);

    const noNote = evaluateIntegrationGate({
      jobs: [{ job_id: 'j1', has_changes: true, diff_inspected: true, blocking_flags: [] }],
      reviewGateMode: 'lean',
      reviewNote: 'ok',
    });
    assert.equal(noNote.allowed, false);
    assert.equal(noNote.reason_code, 'REVIEW_NOTE_REQUIRED');
  });
});

describe('JobManager lightweight review gate & multi-agent compatibility', () => {
  it('isolates single worker in worktree, inlines micro-diff, requires review_note, and persists sign-off', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-rg-single-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false });

    const runRes = await jm.dispatchRun({
      cwd: repo,
      role: 'worker',
      owned_paths: ['src/algo.py'],
      goal: 'Implement step [WRITE:src/algo.py=def step(x):\n    return x + 1]',
    });

    assert.equal(runRes.workspace_mode, 'worktree');
    assert.equal(runRes.host_audit.requires_review, true);
    assert.equal(runRes.host_audit.diff_inspected, true);
    assert.equal(runRes.host_audit.diff_inspected_via, 'inline');
    assert.ok(runRes.diff_preview.includes('return x + 1'));
    assert.deepEqual(runRes.host_audit.blocking_flags, []);
    // Main workspace is still untouched before apply
    assert.ok(!fs.readFileSync(path.join(repo, 'src', 'algo.py'), 'utf8').includes('x + 1'));

    const missingNote = await jm.manageJob({ action: 'apply', job_id: runRes.job_id });
    assert.equal(missingNote.applied, false);
    assert.equal(missingNote.gate_blocked, true);
    assert.equal(missingNote.reason_code, 'REVIEW_NOTE_REQUIRED');

    const applied = await jm.manageJob({
      action: 'apply',
      job_id: runRes.job_id,
      review_note: 'Verified step(x) returns x+1 with mock-check exit 0',
    });
    assert.equal(applied.applied, true);
    assert.ok(fs.readFileSync(path.join(repo, 'src', 'algo.py'), 'utf8').includes('x + 1'));

    const traceContent = fs.readFileSync(runRes.artifacts.trace_md, 'utf8');
    assert.match(traceContent, /Orchestrator Review & Integration Sign-Off/);
    assert.match(traceContent, /Verified step\(x\)/);

    await jm.manageJob({ action: 'cleanup', job_id: runRes.job_id });
  });

  it('omits oversized diff from inline output and blocks integrate until codex_manage(diff)', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-rg-large-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      inlineDiffMaxLines: 5,
    });

    const bigBody = Array.from({ length: 12 }, (_, i) => `line_${i}`).join('\n');
    const batchRes = await jm.dispatchBatch({
      cwd: repo,
      tasks: [{ id: 'w1', role: 'worker', owned_paths: ['src/big.txt'], goal: `Large [WRITE:src/big.txt=${bigBody}]` }],
    });

    const job = batchRes.jobs[0];
    assert.equal(job.diff_preview, undefined);
    assert.ok(job.diff_omitted_reason);
    assert.equal(job.host_audit.diff_inspected, false);
    assert.match(batchRes.recommended_next_action, /REVIEW_REQUIRED/);

    const blocked = await jm.integrateBatch({
      batch_id: batchRes.batch_id,
      action: 'apply_and_cleanup',
      review_note: 'Attempted blind apply without reading diff',
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.gate_blocked, true);
    assert.equal(blocked.reason_code, 'DIFF_NOT_INSPECTED');

    const diffRes = await jm.manageJob({ action: 'diff', job_id: job.job_id });
    assert.match(diffRes.patch_text, /line_11/);

    const okRes = await jm.integrateBatch({
      batch_id: batchRes.batch_id,
      action: 'apply_and_cleanup',
      review_note: 'Inspected all 12 lines via codex_manage(diff)',
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.applied_jobs.length, 1);
  });

  it('blocks integration on [FAKE_VERIFY] / [STALE_VERIFY] unless waived, and enforces strict mode independent reviewer', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-rg-flags-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      reviewGateMode: 'strict',
    });

    const fakeBatch = await jm.dispatchBatch({
      cwd: repo,
      tasks: [{ id: 'w_fake', role: 'worker', owned_paths: ['src/f.txt'], goal: 'Fake [WRITE:src/f.txt=bad] [FAKE_VERIFY]' }],
    });
    assert.ok(fakeBatch.jobs[0].host_audit.blocking_flags.includes('unexecuted_verification'));

    const blockedFake = await jm.integrateBatch({
      batch_id: fakeBatch.batch_id,
      action: 'apply_and_cleanup',
      review_note: 'Checking fake verify block',
    });
    assert.equal(blockedFake.ok, false);
    assert.equal(blockedFake.reason_code, 'BLOCKING_REVIEW_FLAGS');
    await jm.integrateBatch({ batch_id: fakeBatch.batch_id, action: 'cleanup' });

    // Valid worker in strict mode still requires an independent reviewer
    const okBatch = await jm.dispatchBatch({
      cwd: repo,
      tasks: [{ id: 'w_ok', role: 'worker', owned_paths: ['src/ok.txt'], goal: 'Good [WRITE:src/ok.txt=good]' }],
    });
    const needRev = await jm.integrateBatch({
      batch_id: okBatch.batch_id,
      action: 'apply_and_cleanup',
      review_note: 'Reviewed inline diff in strict mode',
    });
    assert.equal(needRev.ok, false);
    assert.equal(needRev.reason_code, 'INDEPENDENT_REVIEW_REQUIRED');

    const revRun = await jm.dispatchRun({
      cwd: repo,
      role: 'reviewer',
      goal: 'Blindly review src/ok.txt diff and output VERDICT: APPROVE',
    });
    assert.equal(revRun.status, 'completed');

    const strictApplied = await jm.integrateBatch({
      batch_id: okBatch.batch_id,
      action: 'apply_and_cleanup',
      review_note: 'Verified with blind reviewer and mock-check exit 0',
      reviewer_job_id: revRun.job_id,
    });
    assert.equal(strictApplied.ok, true);
  });

  it('keeps ordered overlapping DAG tasks (overlap_policy=serialize) on inherit and caps batch inline diff budget', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-rg-dag-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      batchInlineDiffMaxBytes: 300,
    });

    // Ordered overlapping tasks must stay on inherit and NOT throw ordered-worktree error
    const serialBatch = await jm.dispatchBatch({
      cwd: repo,
      overlap_policy: 'serialize',
      tasks: [
        { id: 't1', role: 'worker', owned_paths: ['src/shared.txt'], goal: 'Step 1 [WRITE:src/shared.txt=v1]' },
        { id: 't2', role: 'worker', owned_paths: ['src/shared.txt'], goal: 'Step 2 [WRITE:src/shared.txt=v2]' },
      ],
    });
    assert.equal(serialBatch.counts.completed, 2);
    assert.ok(serialBatch.jobs.every((j) => j.workspace_mode === 'inherit'));

    // Batch inline budget caps total inlined diff bytes across parallel workers
    const pad = 'x'.repeat(180);
    const parBatch = await jm.dispatchBatch({
      cwd: repo,
      tasks: [
        { id: 'p1', role: 'worker', owned_paths: ['src/p1.txt'], goal: `P1 [WRITE:src/p1.txt=${pad}]` },
        { id: 'p2', role: 'worker', owned_paths: ['src/p2.txt'], goal: `P2 [WRITE:src/p2.txt=${pad}]` },
      ],
    });
    const inlinedCount = parBatch.jobs.filter((j) => Boolean(j.diff_preview)).length;
    assert.equal(inlinedCount, 1);
    assert.ok(parBatch.jobs.some((j) => Boolean(j.diff_omitted_reason)));
    await jm.integrateBatch({ batch_id: parBatch.batch_id, action: 'cleanup' });
  });

  it('omits upstream worker self-summary when building blind reviewer prompt', () => {
    const prompt = buildOrchestratorPrompt({
      cwd: '/tmp/repo',
      role: 'reviewer',
      goal: 'Review algorithm diff',
      upstream_handbacks: [
        {
          id: 'w1',
          role: 'worker',
          status: 'completed',
          summary: 'SECRET_WORKER_EXCUSE_DO_NOT_TRUST',
          files_changed: [{ path: 'src/algo.py', action: 'modified' }],
          pitfalls_discovered: ['Boundary N=0'],
        },
      ],
    });
    assert.ok(!prompt.includes('SECRET_WORKER_EXCUSE_DO_NOT_TRUST'));
    assert.ok(prompt.includes('src/algo.py'));
    assert.ok(prompt.includes('Boundary N=0'));
  });
});

describe('orchestrator-guard.mjs Stop review gate & human force_ask', () => {
  it('blocks Stop once on dangling worktree / uninspected diff (even on non-orchestrator turn) and respects blockCap=1', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-rg-hook-mcp-');
    const guardDir = makeTempDir('codex-rg-hook-guard-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      inlineDiffMaxLines: 3,
    });

    const bigBody = Array.from({ length: 8 }, (_, i) => `row_${i}`).join('\n');
    const runRes = await jm.dispatchRun({
      cwd: repo,
      role: 'worker',
      owned_paths: ['src/hook.txt'],
      goal: `Hook test [WRITE:src/hook.txt=${bigBody}]`,
    });

    const env = {
      ...process.env,
      CODEX_MCP_STATE_DIR: stateDir,
      CODEX_ORCHESTRATOR_GUARD_STATE_DIR: guardDir,
      CODEX_ORCHESTRATOR_HUMAN_APPROVE_INTEGRATE: '1',
    };
    const common = {
      conversationId: 'conv_rg_hook',
      cwd: repo,
      lastUserInput: 'Fix the core algorithm using codex',
    };

    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_run', args: { cwd: repo } },
        toolResponse: JSON.stringify(runRes),
      },
      { env },
    );

    // Stop blocks once because diff is uninspected and worktree is dangling
    const stop1 = handleHookEvent({ ...common, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' }, { env });
    assert.equal(stop1.decision, 'continue');
    assert.match(stop1.reason, /uninspected diff/);
    assert.match(stop1.reason, /unintegrated\/uncleaned worktree/);

    // Second Stop hits blockCap=1 and allows
    const stop2 = handleHookEvent({ ...common, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' }, { env });
    assert.equal(stop2.decision, 'allow');

    // PreToolUse with HUMAN_APPROVE_INTEGRATE=1 returns force_ask on integrate apply
    const askIntegrate = handleHookEvent(
      {
        ...common,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'codex_integrate', args: { action: 'apply_and_cleanup' } },
      },
      { env },
    );
    assert.equal(askIntegrate.decision, 'force_ask');

    await jm.manageJob({ action: 'diff', job_id: runRes.job_id });
    await jm.manageJob({
      action: 'apply',
      job_id: runRes.job_id,
      review_note: 'Inspected all 8 rows and mock-check exit 0',
    });
    await jm.manageJob({ action: 'cleanup', job_id: runRes.job_id });

    // Fresh turn after cleanup/integrate allows immediately
    const stopClean = handleHookEvent(
      {
        ...common,
        lastUserInput: 'Finish up',
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
      },
      { env },
    );
    assert.equal(stopClean.decision, 'allow');
  });
});
