import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyErrorCategory,
  classifyTerminalError,
  extractErrorMessage,
  normalizeCodexEvent,
} from '../server/event-normalizer.mjs';
import { parseHandbackFallback } from '../server/backends/exec-backend.mjs';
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

describe('Error classification & normalization', () => {
  it('detects cyber_policy / safety filter as non-retryable policy_refusal and ignores transient errors', () => {
    const cyberMsg =
      'Reconnecting... 1/5 (stream disconnected before completion: ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy)\nmagpie: gpt-6.3-astra refused this request (safety filter: cyber_policy) via ChatGPT)';
    const cls = classifyTerminalError(cyberMsg);
    assert.equal(cls?.category, 'policy_refusal');
    assert.equal(cls?.fastFail, true);
    assert.equal(classifyErrorCategory(cyberMsg), 'policy_refusal');

    assert.equal(classifyTerminalError('Reconnecting... 2/5 (stream disconnected before completion: 503 Service Unavailable)'), null);
    assert.equal(classifyErrorCategory('Reconnecting... 2/5 (stream disconnected before completion: 503 Service Unavailable)'), 'transient_network');
    assert.equal(classifyErrorCategory('HTTP 429 Too Many Requests: rate limit exceeded'), 'rate_limit');
    assert.equal(classifyTerminalError('HTTP 429 Too Many Requests'), null);
  });

  it('extracts error messages and normalizes item.completed error items as category=error', () => {
    const itemErr = {
      type: 'item.completed',
      item: { id: 'item_17', type: 'error', message: 'Falling back from WebSockets to HTTPS transport.' },
    };
    assert.equal(extractErrorMessage(itemErr), 'Falling back from WebSockets to HTTPS transport.');
    const norm = normalizeCodexEvent(itemErr, 39);
    assert.equal(norm.category, 'error');
    assert.equal(norm.phase, 'failed');
    assert.ok(norm.summary.includes('Falling back from WebSockets'));
  });
});

describe('parseHandbackFallback error preservation', () => {
  it('surfaces error and error_category instead of letting stale intermediate text mask failures', () => {
    const hb = parseHandbackFallback(null, '已确认两个高风险路径，我会继续核对其他路径。', 1, false, {
      lastError: 'safety filter: cyber_policy',
      errorCategory: 'policy_refusal',
      fastFailed: true,
    });
    assert.equal(hb.status, 'failed');
    assert.equal(hb.error_category, 'policy_refusal');
    assert.equal(hb.fast_failed, true);
    assert.equal(hb.error, 'safety filter: cyber_policy');
    assert.ok(hb.summary.startsWith('[FAST-FAILED (policy_refusal)]'));
    assert.ok(hb.summary.includes('已确认两个高风险路径'));

    const cancelledAfterErr = parseHandbackFallback(null, 'Intermediate work', 130, true, {
      lastError: '503 Service Unavailable',
      errorCategory: 'transient_network',
      fastFailed: false,
    });
    assert.equal(cancelledAfterErr.status, 'blocked');
    assert.ok(cancelledAfterErr.summary.startsWith('[CANCELLED after error (transient_network)]'));
    assert.equal(cancelledAfterErr.error, '503 Service Unavailable');
  });

  it('preserves failed JSON handbacks and downgrades completed JSON handbacks when exitCode !== 0 with error', () => {
    const tmpDir = makeTempDir('hb-json-');
    const failJsonPath = path.join(tmpDir, 'fail.json');
    fs.writeFileSync(
      failJsonPath,
      JSON.stringify({
        status: 'failed',
        summary: 'Explicit failure summary',
        completed_steps: [],
        remaining_steps: ['step_1'],
        files_changed: [],
        verification: [],
        replan_trigger_hit: null,
        questions_for_orchestrator: [],
        pitfalls_discovered: [],
      }),
      'utf8',
    );
    const preserved = parseHandbackFallback(failJsonPath, '', 1, false, {
      lastError: 'mock failure',
      errorCategory: 'runtime_error',
    });
    assert.equal(preserved.status, 'failed');
    assert.equal(preserved.summary, 'Explicit failure summary');
    assert.equal(preserved.error, 'mock failure');

    const okJsonPath = path.join(tmpDir, 'ok.json');
    fs.writeFileSync(
      okJsonPath,
      JSON.stringify({
        status: 'completed',
        summary: 'Looks done',
        completed_steps: ['step_1'],
        remaining_steps: [],
        files_changed: [],
        verification: [],
        replan_trigger_hit: null,
        questions_for_orchestrator: [],
        pitfalls_discovered: [],
      }),
      'utf8',
    );
    const downgraded = parseHandbackFallback(okJsonPath, '', 1, false, {
      lastError: '502 Bad Gateway',
      errorCategory: 'transient_network',
    });
    assert.equal(downgraded.status, 'failed');
    assert.equal(downgraded.error_category, 'transient_network');
    assert.ok(downgraded.summary.startsWith('[FAILED (transient_network)] 502 Bad Gateway'));
  });
});

describe('JobManager fast-fail & compact digest error exposure', () => {
  it('fast-fails policy_refusal within seconds, keeps siblings intact, and exposes error details in compact_output', async () => {
    const stateDir = makeTempDir('codex-ff-policy-state-');
    const workDir = makeTempDir('codex-ff-policy-work-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      maxConcurrency: 4,
      spawnStaggerMs: 10,
    });

    const t0 = Date.now();
    const res = await jm.dispatchBatch({
      cwd: workDir,
      title: 'Policy Refusal Audit',
      tasks: [
        { id: 'aud_ok', role: 'auditor', goal: 'Normal read-only audit [DELAY:30]' },
        { id: 'aud_refused', role: 'auditor', goal: 'Trigger refusal [POLICY_REFUSAL]' },
      ],
      wait_mode: 'all',
      timeout_seconds: 25,
      compact_output: true,
    });
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 5000, `Expected fast-fail < 5000ms (25s mock sleep aborted), took ${elapsedMs}ms`);
    assert.equal(res.all_done, true);
    assert.equal(res.status, 'partial_failed');
    assert.equal(res.counts.completed, 1);
    assert.equal(res.counts.failed, 1);

    const refused = res.jobs.find((j) => j.worker_name === 'aud_refused');
    assert.equal(refused.status, 'failed');
    assert.equal(refused.exit_code, 1);
    assert.equal(refused.error_category, 'policy_refusal');
    assert.equal(refused.fast_failed, true);
    assert.ok(refused.error_count >= 1);
    assert.ok(refused.last_error.includes('cyber_policy'));
    assert.ok(refused.handback.summary.includes('[FAST-FAILED (policy_refusal)]'));
    assert.ok(refused.handback.summary.includes('已确认两个高风险路径'));

    assert.ok(res.recommended_next_action.includes('policy_refusal'));
    assert.ok(res.recommended_next_action.includes('Rephrase'));
    assert.equal(res.recommended_next_action.includes('deliver final answer'), false);
  });

  it('exposes transient_network errors in compact_output without fast-failing', async () => {
    const stateDir = makeTempDir('codex-transient-state-');
    const workDir = makeTempDir('codex-transient-work-');
    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      defaultLeanMode: false,
      maxConcurrency: 4,
      spawnStaggerMs: 10,
    });

    const res = await jm.dispatchBatch({
      cwd: workDir,
      title: 'Transient Failure Audit',
      tasks: [
        { id: 'aud_transient', role: 'auditor', goal: 'Transient error [RAW_TRANSIENT_FAIL]' },
      ],
      wait_mode: 'all',
      timeout_seconds: 15,
      compact_output: true,
    });

    assert.equal(res.all_done, true);
    assert.equal(res.status, 'failed');
    const job = res.jobs[0];
    assert.equal(job.status, 'failed');
    assert.equal(job.exit_code, 1);
    assert.equal(job.error_category, 'transient_network');
    assert.equal(job.fast_failed, undefined);
    assert.equal(job.error_count, 1);
    assert.ok(job.last_error.includes('503 Service Unavailable'));
    assert.ok(job.handback.summary.includes('[FAILED (exit=1, transient_network)]'));
    assert.ok(res.recommended_next_action.includes('Inspect last_error/error_category'));
  });
});
