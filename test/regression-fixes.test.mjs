import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { ExecBackend, buildScopedReviewPrompt } from '../server/backends/exec-backend.mjs';
import { AppServerBackend } from '../server/backends/app-server-backend.mjs';
import { resolveRoleConfig } from '../server/role-presets.mjs';
import { captureChanges, createWorktree, detectOwnedPathOverlaps } from '../server/worktree.mjs';
import { extractMinimalToml } from '../server/lean-home.mjs';
import { TraceStore } from '../server/trace-store.mjs';
import { JobManager } from '../server/job-manager.mjs';
import { handleHookEvent } from '../hooks/orchestrator-guard.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX = path.join(__dirname, 'mock-batch-codex.mjs');
const MOCK_E2E_CODEX = path.join(__dirname, 'mock-codex.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo() {
  const repo = makeTempDir('reg-git-');
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init');
  git('config', 'user.email', 'reg@example.com');
  git('config', 'user.name', 'Reg Tester');
  fs.writeFileSync(path.join(repo, 'README.md'), 'initial\n', 'utf8');
  fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'packages', 'app', 'index.js'), 'export const x = 1;\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'init');
  return { repo, git };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore
    }
  }
});

describe('Regression fixes (v0.4.1)', () => {
  it('#1 & profile placement: ExecBackend.startReview omits --uncommitted/--base/--commit when instructions provided and puts -p before exec', () => {
    const calls = [];
    const backend = new ExecBackend({ codexBin: MOCK_CODEX });
    backend._spawnCodex = (spec) => {
      calls.push(spec);
      return { pid: 123, promise: Promise.resolve({ exitCode: 0, handback: { status: 'completed', summary: 'ok' } }), cancel: () => {} };
    };

    backend.startReview({
      cwd: 'C:/repo',
      target: 'uncommitted',
      promptText: 'Focus on rounding',
      profile: 'fast',
      lastMessagePath: 'C:/tmp/last.json',
    });
    assert.equal(calls[0].args[0], '-p');
    assert.equal(calls[0].args[1], 'fast');
    assert.ok(!calls[0].args.includes('--uncommitted'));
    assert.equal(calls[0].args[calls[0].args.length - 1], '-');
    assert.match(calls[0].promptText, /uncommitted changes/i);
    assert.match(calls[0].promptText, /Focus on rounding/);

    backend.startReview({
      cwd: 'C:/repo',
      target: 'uncommitted',
      promptText: '',
      lastMessagePath: 'C:/tmp/last.json',
    });
    assert.ok(calls[1].args.includes('--uncommitted'));
    assert.ok(!calls[1].args.includes('-'));
    assert.equal(calls[1].promptText, null);

    assert.match(buildScopedReviewPrompt({ target: 'base', baseBranch: 'main', promptText: 'Check API' }), /git diff main\.\.\.HEAD/);
    assert.match(buildScopedReviewPrompt({ target: 'commit', commitSha: 'abc123', promptText: 'Check fix' }), /git show abc123/);
  });

  it('#2: 2 parallel verifiers stay in inherit mode and do not create worktrees', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('reg-ver-state-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false, spawnStaggerMs: 0 });

    const verCfg = resolveRoleConfig('verifier', {}, {}, { isParallelWriteBatch: true, isGitRepo: true });
    assert.equal(verCfg.workspace_mode, 'inherit');

    const res = await jm.dispatchBatch({
      cwd: repo,
      tasks: [
        { id: 'v1', role: 'verifier', goal: 'Verify A' },
        { id: 'v2', role: 'verifier', goal: 'Verify B' },
      ],
      wait_mode: 'all',
      timeout_seconds: 20,
    });
    assert.equal(res.counts.completed, 2);
    assert.ok(res.jobs.every((j) => j.workspace_mode === 'inherit'));
    assert.equal(res.scheduler.active_total, 0);
  });

  it('#3: overlap_policy=serialize runs overlapping workers sequentially in inherit mode', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('reg-ser-state-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false, spawnStaggerMs: 0 });

    const res = await jm.dispatchBatch({
      cwd: repo,
      overlap_policy: 'serialize',
      tasks: [
        { id: 's1', role: 'worker', owned_paths: ['shared.txt'], goal: 'Write 1 [WRITE:shared.txt=one]' },
        { id: 's2', role: 'worker', owned_paths: ['shared.txt'], goal: 'Write 2 [WRITE:shared.txt=two]' },
      ],
      wait_mode: 'all',
      timeout_seconds: 20,
    });
    assert.equal(res.counts.completed, 2);
    assert.ok(res.jobs.every((j) => j.workspace_mode === 'inherit'));
    assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8').trim(), 'two');
  });

  it('#4 / #5B & #5C: captureChanges captures staged edits, worktree commits, subdir untracked files, and 0-byte empty files', async () => {
    // 1. Staged edits
    const { repo: r1, git: g1 } = initTempGitRepo();
    fs.writeFileSync(path.join(r1, 'README.md'), 'staged edit\n', 'utf8');
    fs.writeFileSync(path.join(r1, 'staged.txt'), 'new staged\n', 'utf8');
    g1('add', 'README.md', 'staged.txt');
    const c1 = await captureChanges({ cwd: r1 });
    assert.equal(c1.changed_files.length, 2);
    assert.match(c1.patch_text, /staged edit/);
    assert.match(c1.patch_text, /new staged/);

    // 2. Worktree commit
    const { repo: r2 } = initTempGitRepo();
    const wtState = makeTempDir('reg-wt-commit-');
    const wt = await createWorktree({ repoRoot: r2, stateDir: wtState, jobId: 'job_wt_commit' });
    fs.writeFileSync(path.join(wt.worktree_path, 'committed.txt'), 'committed work\n', 'utf8');
    execFileSync('git', ['add', 'committed.txt'], { cwd: wt.worktree_path, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'worker commit'], { cwd: wt.worktree_path, windowsHide: true });
    const c2 = await captureChanges({ cwd: wt.worktree_path });
    assert.equal(c2.changed_files.length, 1);
    assert.equal(c2.changed_files[0].path, 'committed.txt');
    assert.match(c2.patch_text, /committed work/);

    // 3. Subdirectory cwd untracked file
    const { repo: r3 } = initTempGitRepo();
    const subCwd = path.join(r3, 'packages', 'app');
    fs.writeFileSync(path.join(subCwd, 'new.js'), 'export const y = 2;\n', 'utf8');
    const c3 = await captureChanges({ cwd: subCwd });
    assert.equal(c3.changed_files.length, 1);
    assert.match(c3.patch_text, /export const y = 2;/);

    // 4. 0-byte empty file passes git apply --check
    const { repo: r4 } = initTempGitRepo();
    fs.writeFileSync(path.join(r4, 'empty.txt'), '', 'utf8');
    const c4 = await captureChanges({ cwd: r4 });
    fs.rmSync(path.join(r4, 'empty.txt'));
    const patchFile = path.join(makeTempDir('reg-empty-patch-'), 'empty.patch');
    fs.writeFileSync(patchFile, c4.patch_text, 'utf8');
    await execFileAsync('git', ['apply', '--check', patchFile], { cwd: r4, windowsHide: true });
  });

  it('#5A: codex_integrate refuses failed worktree jobs by default and cleans them up on action=cleanup', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('reg-fail-int-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false, spawnStaggerMs: 0 });
    const batchRes = await jm.dispatchBatch({
      cwd: repo,
      tasks: [
        { id: 'wf', role: 'worker', workspace_mode: 'worktree', owned_paths: ['bad.txt'], goal: 'Fail [WRITE:bad.txt=bad] [FAIL]' },
      ],
      wait_mode: 'all',
      timeout_seconds: 20,
    });
    assert.equal(batchRes.jobs[0].status, 'failed');
    assert.match(batchRes.recommended_next_action, /cleanup/);

    const blockedInt = await jm.integrateBatch({ batch_id: batchRes.batch_id, action: 'apply_and_cleanup' });
    assert.equal(blockedInt.ok, false);
    assert.match(blockedInt.error, /non-completed/);
    assert.equal(fs.existsSync(path.join(repo, 'bad.txt')), false);

    const cleaned = await jm.integrateBatch({ batch_id: batchRes.batch_id, action: 'cleanup' });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.cleaned_jobs.length, 1);
  });

  it('#5: dispatchBatch mid-validation failure does not leak jobs or batches', async () => {
    const { repo } = initTempGitRepo();
    const nonGit = makeTempDir('reg-nongit-');
    const stateDir = makeTempDir('reg-noleak-');
    const jm = new JobManager({ codexBin: MOCK_CODEX, stateDir, defaultLeanMode: false, spawnStaggerMs: 0 });

    await assert.rejects(
      () =>
        jm.dispatchBatch({
          cwd: repo,
          tasks: [
            { id: 't1', role: 'worker', workspace_mode: 'worktree', owned_paths: ['a.txt'], goal: 'A' },
            { id: 't2', role: 'worker', cwd: nonGit, workspace_mode: 'worktree', owned_paths: ['b.txt'], goal: 'B' },
          ],
        }),
      /requires workspace_mode="worktree"/,
    );
    assert.equal(jm.jobs.size, 0);
    assert.equal(jm.batches.size, 0);
  });

  it('#6: dispatchFork worktree directory & branch match returned job_id', async () => {
    const { repo } = initTempGitRepo();
    const stateDir = makeTempDir('reg-fork-');
    const jm = new JobManager({ codexBin: MOCK_E2E_CODEX, stateDir, defaultLeanMode: false });

    const r1 = await jm.dispatchRun({ cwd: repo, goal: 'SCENARIO_SUCCESS init' });
    const forked = await jm.dispatchFork({
      thread_id: r1.thread_id,
      cwd: repo,
      goal: 'SCENARIO_SUCCESS forked',
      workspace_mode: 'worktree',
    });
    assert.equal(forked.branch_name, `codex-orch/${forked.job_id}`);
    assert.equal(path.basename(forked.worktree_path), forked.job_id);
    await jm.manageJob({ action: 'cleanup', job_id: forked.job_id });
  });

  it('#7: orchestrator-guard unlocks after codex_wait(any) + cancel and tracks multi-batch jobs cleanly', () => {
    const guardDir = makeTempDir('reg-guard-');
    const env = { ...process.env, CODEX_ORCHESTRATOR_GUARD_STATE_DIR: guardDir };
    const common = { conversationId: 'conv_reg_7', lastUserInput: '/codex-orchestrator test' };

    handleHookEvent({ ...common, hookEventName: 'PreInvocation', invocationNum: 0 }, { env });
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_batch', args: { wait_mode: 'none' } },
        toolResponse: JSON.stringify({ batch_id: 'b1', status: 'running', all_done: false, still_running: ['j1', 'j2'] }),
      },
      { env },
    );
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_wait', args: { job_ids: ['j1', 'j2'], mode: 'any' } },
        toolResponse: JSON.stringify({ mode: 'any', all_done: false, still_running: ['j2'] }),
      },
      { env },
    );
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_manage', args: { action: 'cancel', job_id: 'j2' } },
        toolResponse: JSON.stringify({ job_id: 'j2', action: 'cancel', status: 'cancelled' }),
      },
      { env },
    );
    const unlocked = handleHookEvent(
      { ...common, hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { Path: '/tmp/a.js' } } },
      { env },
    );
    assert.equal(unlocked.decision, 'allow');
  });

  it('#8, #9, #11, #14, #15 & continue fallback: TraceStore, glob overlap, partial_failed, windows.shell_path, eviction, continue', async () => {
    // #8: TraceStore preserves batch_id/role/worker_name in thread.started index append
    const stateDir = makeTempDir('reg-trace-');
    const store = new TraceStore(stateDir);
    const ctx = store.initRun(
      {
        job_id: 'job_idx_1',
        batch_id: 'batch_idx_1',
        batch_title: 'My Batch',
        role: 'auditor',
        worker_name: 'aud_1',
        cwd: stateDir,
        workspace_mode: 'inherit',
        status: 'queued',
      },
      'prompt',
    );
    store.appendRawEvent(ctx, JSON.stringify({ type: 'thread.started', thread_id: 'th_idx_1' }), {
      type: 'thread.started',
      thread_id: 'th_idx_1',
    });
    const hist = store.listHistory({ limit: 5 });
    assert.equal(hist[0].batch_id, 'batch_idx_1');
    assert.equal(hist[0].role, 'auditor');
    assert.equal(hist[0].worker_name, 'aud_1');

    // #9: detectOwnedPathOverlaps catches globstar & prefix/suffix overlaps without false positives
    assert.equal(
      detectOwnedPathOverlaps([
        { id: 'a', sandbox: 'workspace-write', owned_paths: ['**/*.ts'] },
        { id: 'b', sandbox: 'workspace-write', owned_paths: ['src/**'] },
      ]).length,
      1,
    );
    assert.equal(
      detectOwnedPathOverlaps([
        { id: 'a', sandbox: 'workspace-write', owned_paths: ['src/foo*.ts'] },
        { id: 'b', sandbox: 'workspace-write', owned_paths: ['src/*bar.ts'] },
      ]).length,
      1,
    );
    assert.equal(
      detectOwnedPathOverlaps([
        { id: 'a', sandbox: 'workspace-write', owned_paths: ['**/*.ts'] },
        { id: 'b', sandbox: 'workspace-write', owned_paths: ['**/*.md'] },
      ]).length,
      0,
    );

    // #14: extractMinimalToml strips windows.shell_path
    const tomlRes = extractMinimalToml('model = "m"\n[windows]\nsandbox = "unelevated"\nshell_path = "pwsh.exe"\n', {
      platform: 'win32',
    });
    assert.doesNotMatch(tomlRes.toml, /shell_path/);

    // #11, #15 & continue after worktree cleanup
    const { repo } = initTempGitRepo();
    const jmDir = makeTempDir('reg-jm-');
    const jm = new JobManager({ codexBin: MOCK_E2E_CODEX, stateDir: jmDir, defaultLeanMode: false, maxRetainedJobs: 2 });
    assert.equal(jm._computeBatchCounts([{ status: 'completed' }, { status: 'cancelled' }]).status, 'partial_failed');

    const wtRun = await jm.dispatchRun({ cwd: repo, workspace_mode: 'worktree', goal: 'SCENARIO_SLICE_A wt' });
    await jm.manageJob({ action: 'cleanup', job_id: wtRun.job_id });
    assert.equal(fs.existsSync(wtRun.worktree_path), false);

    const contRun = await jm.dispatchContinue({ thread_id: wtRun.thread_id, review_feedback: 'SCENARIO_SUCCESS after cleanup' });
    assert.equal(contRun.status, 'completed');
    assert.equal(contRun.workspace_mode, 'inherit');

    await jm.dispatchRun({ cwd: repo, goal: 'SCENARIO_SUCCESS 3rd' });
    assert.ok(jm.jobs.size <= 2);
  });

  it('#10: AppServerBackend emits single thread/started even when server emits notification', async () => {
    const serverScript = path.join(makeTempDir('reg-app-'), 'mock-app.mjs');
    fs.writeFileSync(
      serverScript,
      `
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
    else if (msg.method === 'thread/start') {
      process.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'th_dup_1' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'th_dup_1' } } }) + '\\n');
    } else if (msg.method === 'turn/start') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 't1' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'item/completed', params: { item: { id: 'a1', type: 'agentMessage', text: '{"status":"completed","summary":"ok","completed_steps":[],"remaining_steps":[],"files_changed":[],"verification":[],"replan_trigger_hit":null,"questions_for_orchestrator":[],"pitfalls_discovered":[]}' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 't1', status: 'completed' } } }) + '\\n');
    }
  }
});
`,
      'utf8',
    );
    const backend = new AppServerBackend({ codexBin: serverScript });
    const events = [];
    const handle = backend.startRun(
      { cwd: os.tmpdir(), promptText: 'hi', leanMode: false },
      { onEvent: (_, obj) => events.push(obj) },
    );
    await handle.promise;
    const startedEvents = events.filter((e) => e.method === 'thread/started');
    assert.equal(startedEvents.length, 1);
  });
});
