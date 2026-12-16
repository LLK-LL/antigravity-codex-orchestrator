import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JobScheduler } from '../server/scheduler.mjs';
import { JobManager } from '../server/job-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = path.join(__dirname, 'mock-batch-codex.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe('JobScheduler dual-pool & DAG', () => {
  it('enforces maxConcurrency and maxWriteConcurrency while queuing FIFO without throwing', async () => {
    const sched = new JobScheduler({ maxConcurrency: 4, maxWriteConcurrency: 2, maxQueueSize: 16, spawnStaggerMs: 0 });
    let peakTotal = 0;
    let peakWrite = 0;
    const completed = [];

    const makeTask = (jobId, isWrite, delayMs = 35) =>
      new Promise((resolve) => {
        sched.enqueue({
          jobId,
          isWrite,
          startCallback: async () => {
            peakTotal = Math.max(peakTotal, sched.activeTotal);
            peakWrite = Math.max(peakWrite, sched.activeWrite);
            await new Promise((r) => setTimeout(r, delayMs));
            completed.push(jobId);
            resolve();
          },
        });
      });

    await Promise.all([
      makeTask('r1', false),
      makeTask('r2', false),
      makeTask('w1', true),
      makeTask('w2', true),
      makeTask('w3', true),
      makeTask('w4', true),
    ]);

    assert.equal(completed.length, 6);
    assert.ok(peakTotal <= 4, `peakTotal=${peakTotal} should be <= 4`);
    assert.ok(peakWrite <= 2, `peakWrite=${peakWrite} should be <= 2`);
  });

  it('cascades skip when upstream dependency fails', async () => {
    const sched = new JobScheduler({ maxConcurrency: 4, maxWriteConcurrency: 2, maxQueueSize: 8, spawnStaggerMs: 0 });
    let upstreamStatus = 'running';
    let skippedReason = null;
    let downstreamRan = false;

    const p1 = new Promise((resolve) => {
      sched.enqueue({
        jobId: 'up',
        isWrite: false,
        startCallback: async () => {
          await new Promise((r) => setTimeout(r, 20));
          upstreamStatus = 'failed';
          resolve();
        },
      });
    });

    const p2 = new Promise((resolve) => {
      sched.enqueue({
        jobId: 'down',
        isWrite: false,
        checkDependencies: () => {
          if (upstreamStatus === 'running') return 'waiting';
          if (upstreamStatus === 'failed') return { status: 'failed', reason: 'upstream failed' };
          return 'ready';
        },
        startCallback: async () => {
          downstreamRan = true;
          resolve();
        },
        skipCallback: (reason) => {
          skippedReason = reason;
          resolve();
        },
      });
    });

    await Promise.all([p1, p2]);
    assert.equal(downstreamRan, false);
    assert.equal(skippedReason, 'upstream failed');
  });
});

describe('JobManager DAG waves & fail_fast', () => {
  it('injects Wave 1 upstream handbacks into Wave 2 prompt and skips downstream on failure', async () => {
    const stateDir = makeTempDir('codex-sched-state-');
    const workDir = makeTempDir('codex-sched-work-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      leanMode: false,
      defaultLeanMode: false,
      maxConcurrency: 4,
      maxWriteConcurrency: 2,
      spawnStaggerMs: 10,
    });

    const res = await jm.dispatchBatch({
      cwd: workDir,
      title: 'Two-wave DAG',
      tasks: [
        { id: 'exp_ok', role: 'explorer', goal: 'Map module A [DELAY:20]' },
        { id: 'exp_fail', role: 'explorer', goal: 'Fail probe [FAIL] [DELAY:20]' },
        { id: 'w_after_ok', role: 'worker', owned_paths: ['a.txt'], goal: 'Implement after ok', depends_on: ['exp_ok'] },
        { id: 'w_after_fail', role: 'worker', owned_paths: ['b.txt'], goal: 'Should be skipped', depends_on: ['exp_fail'] },
      ],
      wait_mode: 'all',
      timeout_seconds: 30,
    });

    assert.equal(res.all_done, true);
    assert.equal(res.counts.completed, 2);
    assert.equal(res.counts.failed, 1);
    assert.equal(res.counts.skipped, 1);

    const wOk = res.jobs.find((j) => j.worker_name === 'w_after_ok');
    assert.equal(wOk.status, 'completed');
    assert.ok(wOk.handback.summary.includes('exp_ok'), 'Wave 2 should receive Wave 1 summary');

    const wSkip = res.jobs.find((j) => j.worker_name === 'w_after_fail');
    assert.equal(wSkip.status, 'skipped');
  });

  it('rejects cyclic depends_on', async () => {
    const stateDir = makeTempDir('codex-cyc-state-');
    const workDir = makeTempDir('codex-cyc-work-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false });

    await assert.rejects(
      () =>
        jm.dispatchBatch({
          cwd: workDir,
          tasks: [
            { id: 'a', goal: 'A', depends_on: ['b'] },
            { id: 'b', goal: 'B', depends_on: ['a'] },
          ],
        }),
      /Cyclic depends_on/,
    );
  });

  it('supports fail_fast cancellation of queued tasks', async () => {
    const stateDir = makeTempDir('codex-ff-state-');
    const workDir = makeTempDir('codex-ff-work-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      maxConcurrency: 1,
      maxWriteConcurrency: 1,
      spawnStaggerMs: 0,
    });

    const res = await jm.dispatchBatch({
      cwd: workDir,
      fail_fast: true,
      tasks: [
        { id: 't1', role: 'explorer', goal: 'Fail fast [FAIL] [DELAY:25]' },
        { id: 't2', role: 'explorer', goal: 'Queued task [DELAY:200]' },
      ],
      wait_mode: 'all',
      timeout_seconds: 30,
    });

    assert.equal(res.all_done, true);
    const t2 = res.jobs.find((j) => j.worker_name === 't2');
    assert.equal(t2.status, 'cancelled');
  });

  it('keeps compact codex_status under 8KB with 15+ historical runs and supports waitForJobs without explicit ids', async () => {
    const stateDir = makeTempDir('codex-status-state-');
    const workDir = makeTempDir('codex-status-work-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      maxConcurrency: 4,
      spawnStaggerMs: 0,
    });

    for (let i = 0; i < 16; i += 1) {
      jm.traceStore._appendIndexRecord({
        job_id: `job_hist_${i}`,
        batch_id: `batch_hist_${i}`,
        role: 'auditor',
        worker_name: `Worker ${i}`,
        status: 'completed',
        exit_code: 0,
        duration_ms: 1000 + i,
        started_at: new Date(Date.now() - (20 - i) * 1000).toISOString(),
        ended_at: new Date(Date.now() - (19 - i) * 1000).toISOString(),
        goal: 'A'.repeat(180),
        handback_summary: 'B'.repeat(240),
      });
    }

    const statusObj = jm.getStatus({});
    const statusSize = Buffer.byteLength(JSON.stringify(statusObj, null, 2), 'utf8');
    assert.ok(statusSize < 8192, `Expected compact status < 8192 bytes, got ${statusSize}`);
    for (const key of [
      'active_count',
      'queued_count',
      'active_write_count',
      'max_concurrency',
      'max_write_concurrency',
      'scheduler',
      'active_batches',
      'active_jobs',
      'queued_jobs',
      'recent_history',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(statusObj, key), `Missing key: ${key}`);
    }

    const asyncRun = await jm.dispatchRun({
      cwd: workDir,
      role: 'explorer',
      goal: 'Async wait default [DELAY:80]',
      wait_seconds: 0,
    });
    assert.ok(asyncRun.status === 'queued' || asyncRun.status === 'running');

    const waited = await jm.waitForJobs({ mode: 'all', timeout_seconds: 10 });
    assert.equal(waited.all_done, true);
    assert.equal(waited.counts.completed, 1);
  });
});
