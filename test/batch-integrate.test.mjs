import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveRoleConfig } from '../server/role-presets.mjs';
import { applyBatchWorktreePatches, detectOwnedPathOverlaps } from '../server/worktree.mjs';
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

    const applyRes = await jm.integrateBatch({ batch_id: batchRes.batch_id, action: 'apply_and_cleanup' });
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
});
