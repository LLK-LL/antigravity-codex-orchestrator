import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRoleConfig } from '../server/role-presets.mjs';
import { applyBatchWorktreePatches, createWorktree, detectOwnedPathOverlaps } from '../server/worktree.mjs';
import { JobManager } from '../server/job-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = path.join(__dirname, 'mock-batch-codex.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo() {
  const repo = makeTempDir('codex-git-repo-');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repo, 'README.md'), 'initial\n', 'utf8');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'base.txt'), 'line1\n', 'utf8');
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

describe('Role presets & overlap detection', () => {
  it('resolves read-only and write roles cleanly', () => {
    const cfg = { fastModel: 'fast-m', explorerEffort: 'low', verifierEffort: 'medium', defaultModel: 'main-m' };
    const exp = resolveRoleConfig('explorer', {}, cfg, { isParallelWriteBatch: true, isGitRepo: true });
    assert.equal(exp.sandbox, 'read-only');
    assert.equal(exp.workspace_mode, 'inherit');
    assert.equal(exp.reasoning_effort, 'low');
    assert.equal(exp.model, 'fast-m');

    const wrk = resolveRoleConfig('worker', {}, cfg, { isParallelWriteBatch: true, isGitRepo: true });
    assert.equal(wrk.sandbox, 'workspace-write');
    assert.equal(wrk.workspace_mode, 'worktree');
    assert.equal(wrk.model, 'main-m');

    const ver = resolveRoleConfig('verifier', {}, cfg, { isParallelWriteBatch: true, isGitRepo: true });
    assert.equal(ver.sandbox, 'workspace-write');
    assert.deepEqual(ver.owned_paths, []);
    assert.equal(ver.reasoning_effort, 'medium');
  });

  it('detects overlapping owned_paths and ignores disjoint paths', () => {
    const ov1 = detectOwnedPathOverlaps([
      { id: 'w1', sandbox: 'workspace-write', owned_paths: ['src/auth/**'] },
      { id: 'w2', sandbox: 'workspace-write', owned_paths: ['src/auth/login.ts'] },
    ]);
    assert.equal(ov1.length, 1);

    const ov2 = detectOwnedPathOverlaps([
      { id: 'w1', sandbox: 'workspace-write', owned_paths: ['src/auth/**'] },
      { id: 'w2', sandbox: 'workspace-write', owned_paths: ['src/billing/**'] },
    ]);
    assert.equal(ov2.length, 0);
  });
});

describe('codex_batch + codex_integrate in real Git repo', () => {
  it('runs 3 parallel worktree workers, integrates all patches, and cleans up', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-int-state-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      maxConcurrency: 8,
      maxWriteConcurrency: 4,
      spawnStaggerMs: 10,
    });

    const batchRes = await jm.dispatchBatch({
      cwd: repo,
      title: 'Parallel 3-module edit',
      tasks: [
        { id: 'w1', role: 'worker', owned_paths: ['src/a.txt'], goal: 'Create A [WRITE:src/a.txt=alpha]' },
        { id: 'w2', role: 'worker', owned_paths: ['src/b.txt'], goal: 'Create B [WRITE:src/b.txt=beta]' },
        { id: 'w3', role: 'worker', owned_paths: ['src/c.txt'], goal: 'Create C [WRITE:src/c.txt=gamma]' },
      ],
      wait_mode: 'all',
      timeout_seconds: 30,
    });

    assert.equal(batchRes.all_done, true);
    assert.equal(batchRes.counts.completed, 3);
    assert.ok(batchRes.jobs.every((j) => j.workspace_mode === 'worktree'));

    const checkRes = await jm.integrateBatch({ batch_id: batchRes.batch_id, action: 'check' });
    assert.equal(checkRes.ok, true);

    const applyRes = await jm.integrateBatch({
      batch_id: batchRes.batch_id,
      action: 'apply_and_cleanup',
      review_note: 'Reviewed 3 disjoint parallel patches and mock-check exit 0',
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.applied_jobs.length, 3);
    assert.equal(applyRes.cleaned_jobs.length, 3);

    assert.equal(fs.readFileSync(path.join(repo, 'src', 'a.txt'), 'utf8').trim(), 'alpha');
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'b.txt'), 'utf8').trim(), 'beta');
    assert.equal(fs.readFileSync(path.join(repo, 'src', 'c.txt'), 'utf8').trim(), 'gamma');
  });

  it('rolls back previously applied patches if a later patch fails', async () => {
    const { repo } = initTempGitRepo();
    const p1 = path.join(makeTempDir('patch1-'), 'p1.patch');
    const p2 = path.join(makeTempDir('patch2-'), 'p2.patch');

    fs.writeFileSync(
      p1,
      [
        'diff --git a/src/p1.txt b/src/p1.txt',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/p1.txt',
        '@@ -0,0 +1,1 @@',
        '+hello',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      p2,
      [
        'diff --git a/src/nonexistent.txt b/src/nonexistent.txt',
        '--- a/src/nonexistent.txt',
        '+++ b/src/nonexistent.txt',
        '@@ -1,1 +1,1 @@',
        '-old',
        '+new',
        '',
      ].join('\n'),
      'utf8',
    );

    const res = await applyBatchWorktreePatches({
      repoRoot: repo,
      jobs: [
        { job_id: 'j1', patchPath: p1 },
        { job_id: 'j2', patchPath: p2 },
      ],
      threeWay: true,
      rollbackOnError: true,
    });

    assert.equal(res.applied, false);
    assert.equal(res.rolled_back, true);
    assert.equal(fs.existsSync(path.join(repo, 'src', 'p1.txt')), false);
  });

  it('supports base_mode=dirty_tracked so worktree sees uncommitted tracked edits', async () => {
    const { repo } = initTempGitRepo();
    fs.writeFileSync(path.join(repo, 'src', 'base.txt'), 'line1\ndirty_from_host\n', 'utf8');

    const stateDir = makeTempDir('codex-dirty-state-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false });

    const batchRes = await jm.dispatchBatch({
      cwd: repo,
      tasks: [
        {
          id: 'w1',
          role: 'worker',
          workspace_mode: 'worktree',
          base_mode: 'dirty_tracked',
          owned_paths: ['src/out.txt'],
          goal: 'Check dirty [WRITE:src/out.txt=ok]',
        },
      ],
      wait_mode: 'all',
      timeout_seconds: 30,
    });

    assert.equal(batchRes.counts.completed, 1);
    const job = jm.jobs.get(batchRes.jobs[0].job_id);
    assert.ok(fs.readFileSync(path.join(job.worktree_path, 'src', 'base.txt'), 'utf8').includes('dirty_from_host'));
    await jm.integrateBatch({ batch_id: batchRes.batch_id, action: 'cleanup' });
  });

  it('reconciles orphaned jobs on startup, unblocks cleanup/wait/cancel, and preserves live jobs', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-orphan-state-');

    const jm1 = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false });
    const wt = await createWorktree({
      repoRoot: repo,
      stateDir,
      jobId: 'job_orphan_1',
      baseRef: 'HEAD',
      baseMode: 'head',
    });

    const ctx1 = jm1.traceStore.initRun(
      {
        job_id: 'job_orphan_1',
        batch_id: 'batch_orphan_1',
        role: 'worker',
        worker_name: 'Orphan Worker',
        cwd: wt.worktree_path,
        base_cwd: repo,
        repo_root: repo,
        workspace_mode: 'worktree',
        worktree_path: wt.worktree_path,
        branch_name: wt.branch_name,
        base_commit: wt.base_commit,
        server_pid: 999999,
        status: 'running',
        started_at: new Date(Date.now() - 60000).toISOString(),
      },
      'orphan prompt',
    );
    // Also seed a legacy running job (no server_pid, no pid) to test manageJob(cancel)
    const ctxLegacy = jm1.traceStore.initRun(
      {
        job_id: 'job_legacy_1',
        role: 'explorer',
        worker_name: 'Legacy Explorer',
        cwd: repo,
        base_cwd: repo,
        repo_root: repo,
        workspace_mode: 'inherit',
        server_pid: null,
        status: 'running',
        started_at: new Date().toISOString(),
      },
      'legacy prompt',
    );
    delete ctxLegacy.meta.server_pid;
    fs.writeFileSync(ctxLegacy.files.metaPath, JSON.stringify(ctxLegacy.meta, null, 2), 'utf8');

    jm1.traceStore.saveBatchMeta({
      batch_id: 'batch_orphan_1',
      title: 'Orphan Batch',
      cwd: repo,
      created_at: new Date().toISOString(),
      workers: [{ id: 'w1', job_id: 'job_orphan_1', role: 'worker', status: 'running', workspace_mode: 'worktree' }],
    });

    // Fresh JobManager reconciles dead server_pid=999999 on startup
    const jm2 = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false });
    const reconciledMeta = jm2.traceStore.getRunMeta('job_orphan_1');
    assert.equal(reconciledMeta.status, 'failed');
    assert.equal(reconciledMeta.orphaned, true);

    // waitForJobs returns immediately with all_done: true
    const waitRes = await jm2.waitForJobs({ batch_id: 'batch_orphan_1', mode: 'all', timeout_seconds: 5 });
    assert.equal(waitRes.all_done, true);

    // cleanup succeeds and removes the orphaned worktree
    const cleanRes = await jm2.integrateBatch({ batch_id: 'batch_orphan_1', action: 'cleanup' });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.cleaned_jobs.includes('job_orphan_1'), true);
    assert.equal(fs.existsSync(wt.worktree_path), false);

    // manageJob(cancel) transitions legacy running job to cancelled
    const cancelRes = await jm2.manageJob({ action: 'cancel', job_id: 'job_legacy_1' });
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.orphaned, true);

    // Live in-memory job is never reconciled
    const liveMap = new Map([['job_live_1', { status: 'running' }]]);
    const liveCheck = jm2.traceStore.reconcileOrphanedRun('job_live_1', { activeJobsMap: liveMap });
    assert.equal(liveCheck.reconciled, false);
    assert.equal(ctx1.meta.job_id, 'job_orphan_1');
  });

  it('skips captureChanges for read-only inherit tasks so external edits do not trigger false out_of_scope_edits', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('codex-ro-state-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false });

    const runPromise = jm.dispatchRun({
      cwd: repo,
      role: 'explorer',
      goal: 'Explore [DELAY:150]',
      wait_seconds: 30,
    });
    setTimeout(() => {
      fs.writeFileSync(path.join(repo, 'EXTERNAL_DOC.md'), 'external\n', 'utf8');
    }, 30);

    const res = await runPromise;
    assert.equal(res.status, 'completed');
    assert.deepEqual(res.host_facts.changed_files, []);
    assert.deepEqual(res.host_facts.out_of_scope_edits, []);
    const patchContent = fs.readFileSync(res.artifacts.changes_patch, 'utf8');
    assert.equal(patchContent, '');
  });

  it('does not count verifier(owned_paths=[]) against write concurrency and captures one atomic dirty_tracked snapshot per batch', async () => {
    const { repo, git } = initTempGitRepo();
    const headSha = git('rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(repo, 'src', 'base.txt'), 'line1\nsnapshot_v1\n', 'utf8');

    const stateDir = makeTempDir('codex-snap-state-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      maxConcurrency: 4,
      maxWriteConcurrency: 1,
      spawnStaggerMs: 10,
    });

    const batchInit = await jm.dispatchBatch({
      cwd: repo,
      tasks: [
        {
          id: 'ver',
          role: 'verifier',
          sandbox: 'danger-full-access',
          owned_paths: [],
          goal: 'Verify baseline [DELAY:180]',
        },
        {
          id: 'w1',
          role: 'worker',
          workspace_mode: 'worktree',
          base_mode: 'dirty_tracked',
          owned_paths: ['src/w1.txt'],
          goal: 'Write w1 [WRITE:src/w1.txt=1] [DELAY:200]',
        },
        {
          id: 'w2',
          role: 'worker',
          workspace_mode: 'worktree',
          base_mode: 'dirty_tracked',
          owned_paths: ['src/w2.txt'],
          goal: 'Write w2 [WRITE:src/w2.txt=2] [DELAY:20]',
        },
      ],
      wait_mode: 'none',
    });

    // Mutate tracked file on host after dispatchBatch captured the snapshot, while w2 is queued behind w1
    fs.writeFileSync(path.join(repo, 'src', 'base.txt'), 'line1\nsnapshot_v2_after_dispatch\n', 'utf8');

    const res = await jm.waitForJobs({ batch_id: batchInit.batch_id, mode: 'all', timeout_seconds: 30 });
    assert.equal(res.all_done, true);
    assert.equal(res.counts.completed, 3);

    const verJob = jm.jobs.get(res.jobs.find((j) => j.worker_name === 'ver').job_id);
    const w1Job = jm.jobs.get(res.jobs.find((j) => j.worker_name === 'w1').job_id);
    const w2Job = jm.jobs.get(res.jobs.find((j) => j.worker_name === 'w2').job_id);
    assert.ok(w1Job.base_commit);
    assert.notEqual(w1Job.base_commit, headSha, 'dirty_tracked snapshot should differ from HEAD');
    assert.equal(w1Job.base_commit, w2Job.base_commit, 'All batch worktrees should share the same atomic dirty_tracked snapshot');
    assert.ok(Date.parse(w1Job.started_at) - Date.parse(verJob.started_at) < 120, 'verifier should not block w1 write slot');
    const baseText = fs.readFileSync(path.join(w2Job.worktree_path, 'src', 'base.txt'), 'utf8');
    assert.ok(baseText.includes('snapshot_v1'), `Expected snapshot_v1 in w2 base.txt, got: ${JSON.stringify(baseText)}`);

    await jm.integrateBatch({ batch_id: res.batch_id, action: 'cleanup' });
  });
});
