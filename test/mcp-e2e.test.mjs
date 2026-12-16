import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PROJECT_ROOT, 'server', 'index.mjs');
const MOCK_CODEX_PATH = path.join(PROJECT_ROOT, 'test', 'mock-codex.mjs');

class McpTestClient {
  constructor(env = {}, options = {}) {
    this.roots = options.roots || null;
    this.child = spawn(process.execPath, [SERVER_PATH], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buf = '';

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        // Handle server-initiated requests (e.g. roots/list)
        if (msg.id !== undefined && typeof msg.method === 'string') {
          if (msg.method === 'roots/list') {
            this.child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: this.roots || [] } }) + '\n',
            );
          } else {
            this.child.stdin.write(
              JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\n',
            );
          }
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async callTool(name, args = {}) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.equal(res.isError, false, `Tool ${name} returned error: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => {
      this.child.once('close', resolve);
      setTimeout(() => {
        try {
          this.child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 1500);
    });
  }
}

function createTempRepo() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-e2e-'));
  const repoDir = path.join(tmpRoot, 'repo');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Initial Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  return { tmpRoot, repoDir, stateDir };
}

test('MCP E2E: full Orchestrator lifecycle, worktrees, trace replay, and cross-restart persistence', async () => {
  const { tmpRoot, repoDir, stateDir } = createTempRepo();
  const env = {
    CODEX_BIN: MOCK_CODEX_PATH,
    CODEX_MCP_STATE_DIR: stateDir,
    CODEX_MCP_DEFAULT_WAIT_SECONDS: '30',
  };

  let client = new McpTestClient(env);

  try {
    // 1. Handshake & Discovery
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.serverInfo.name, 'codex-orchestrator');
    client.notify('notifications/initialized', {});
    await client.request('ping', {});

    const toolList = await client.request('tools/list', {});
    const toolNames = toolList.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'codex_batch',
      'codex_continue',
      'codex_fork',
      'codex_integrate',
      'codex_manage',
      'codex_open_inspector',
      'codex_review',
      'codex_run',
      'codex_status',
      'codex_trace',
      'codex_ui_control',
      'codex_ui_get_detail',
      'codex_ui_list_threads',
      'codex_ui_poll_stream',
      'codex_wait',
    ]);

    // 2. Single codex_run (inherit) + verify all trace artifacts
    const run1 = await client.callTool('codex_run', {
      cwd: repoDir,
      workspace_mode: 'inherit',
      goal: 'SCENARIO_SUCCESS create feature.txt',
      plan_steps: ['Write feature.txt', 'Run verification'],
      owned_paths: ['feature.txt'],
      readonly_paths: ['README.md'],
      verify_commands: ['node check'],
    });
    assert.equal(run1.status, 'completed');
    assert.equal(run1.handback.status, 'completed');
    assert.ok(run1.thread_id);
    assert.equal(run1.host_facts.out_of_scope_edits.length, 0);
    assert.ok(fs.existsSync(run1.artifacts.trace_md));
    assert.ok(fs.existsSync(run1.artifacts.prompt_md));
    assert.ok(fs.existsSync(run1.artifacts.raw_events_jsonl));
    assert.ok(fs.existsSync(run1.artifacts.timeline_jsonl));
    assert.ok(fs.existsSync(run1.artifacts.handback_json));
    assert.ok(fs.existsSync(run1.artifacts.changes_patch));

    // 3. Out-of-scope detection
    const runOos = await client.callTool('codex_run', {
      cwd: repoDir,
      workspace_mode: 'inherit',
      goal: 'SCENARIO_OUT_OF_SCOPE touch forbidden README',
      owned_paths: ['feature.txt'],
      readonly_paths: ['README.md'],
    });
    assert.ok(runOos.host_facts.out_of_scope_edits.some((e) => e.path === 'README.md'));
    // Reset README.md in repoDir so worktree base stays clean
    execFileSync('git', ['checkout', '--', 'README.md'], { cwd: repoDir });

    // 4. Replan -> Continue multi-turn session
    const runReplan = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_REPLAN test replan handoff',
      replan_if: ['Public interface mismatch'],
    });
    assert.equal(runReplan.handback.status, 'replan_required');
    assert.equal(runReplan.handback.replan_trigger_hit, 'Public interface mismatch');

    const runCont = await client.callTool('codex_continue', {
      thread_id: runReplan.thread_id,
      review_feedback: 'Proceed with SCENARIO_SUCCESS and update feature.txt',
      owned_paths: ['feature.txt'],
    });
    assert.equal(runCont.thread_id, runReplan.thread_id);
    assert.equal(runCont.parent_job_id, runReplan.job_id);
    assert.equal(runCont.turn_number, 2);
    assert.equal(runCont.handback.status, 'completed');

    // Aggregated thread timeline across both turns
    const threadTl = await client.callTool('codex_trace', {
      action: 'timeline',
      thread_id: runReplan.thread_id,
      limit: 100,
    });
    assert.ok(threadTl.events.some((e) => e.job_id === runReplan.job_id && e.turn_number === 1));
    assert.ok(threadTl.events.some((e) => e.job_id === runCont.job_id && e.turn_number === 2));

    // 5. Parallel worktree fan-out -> wait -> diff -> apply -> cleanup
    const sliceA = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_SLICE_A implement slice A',
      workspace_mode: 'worktree',
      owned_paths: ['slice_a.txt'],
      wait_seconds: 0,
    });
    const sliceB = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_SLICE_B implement slice B',
      workspace_mode: 'worktree',
      owned_paths: ['slice_b.txt'],
      wait_seconds: 0,
    });
    assert.ok(['running', 'queued'].includes(sliceA.status), `unexpected status: ${sliceA.status}`);
    assert.ok(['running', 'queued'].includes(sliceB.status), `unexpected status: ${sliceB.status}`);

    const waited = await client.callTool('codex_wait', {
      job_ids: [sliceA.job_id, sliceB.job_id],
      mode: 'all',
      timeout_seconds: 30,
    });
    assert.equal(waited.all_done, true);

    const diffA = await client.callTool('codex_manage', { action: 'diff', job_id: sliceA.job_id });
    assert.match(diffA.patch_text, /slice_a\.txt/);

    const applyA = await client.callTool('codex_manage', {
      action: 'apply',
      job_id: sliceA.job_id,
      review_note: 'Reviewed slice_a diff and verified exit 0',
    });
    assert.equal(applyA.applied, true);
    const applyB = await client.callTool('codex_manage', {
      action: 'apply',
      job_id: sliceB.job_id,
      review_note: 'Reviewed slice_b diff and verified exit 0',
    });
    assert.equal(applyB.applied, true);

    assert.equal(fs.readFileSync(path.join(repoDir, 'slice_a.txt'), 'utf8').replace(/\r\n/g, '\n'), 'slice A output\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'slice_b.txt'), 'utf8').replace(/\r\n/g, '\n'), 'slice B output\n');

    const cleanA = await client.callTool('codex_manage', { action: 'cleanup', job_id: sliceA.job_id });
    const cleanB = await client.callTool('codex_manage', { action: 'cleanup', job_id: sliceB.job_id });
    assert.equal(cleanA.cleaned, true);
    assert.equal(cleanB.cleaned, true);

    // 6. Fork & Review
    const forked = await client.callTool('codex_fork', {
      thread_id: run1.thread_id,
      goal: 'SCENARIO_SUCCESS forked exploration',
    });
    assert.notEqual(forked.thread_id, run1.thread_id);
    assert.equal(forked.status, 'completed');

    const reviewed = await client.callTool('codex_review', {
      cwd: repoDir,
      target: 'uncommitted',
      title: 'Check slices',
    });
    assert.equal(reviewed.status, 'completed');
    assert.match(reviewed.handback.summary, /Review complete/);

    // 7. Slow job -> status -> cancel
    const slowJob = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_SLOW long running job',
      wait_seconds: 0,
    });
    assert.ok(['running', 'queued'].includes(slowJob.status), `unexpected status: ${slowJob.status}`);
    const statusRes = await client.callTool('codex_status', { job_id: slowJob.job_id });
    assert.ok(['running', 'queued'].includes(statusRes.status), `unexpected status: ${statusRes.status}`);

    const cancelRes = await client.callTool('codex_manage', { action: 'cancel', job_id: slowJob.job_id });
    assert.equal(cancelRes.status, 'cancelled');

    // 8. Trace event detail, audit, search, and MCP resources
    const evDetail = await client.callTool('codex_trace', { action: 'event', job_id: run1.job_id, seq: 1 });
    assert.equal(evDetail.raw_event.type, 'thread.started');

    const auditMd = await client.callTool('codex_trace', {
      action: 'audit',
      job_id: run1.job_id,
      start_line: 1,
      end_line: 120,
    });
    assert.match(auditMd.content, /Codex Execution Trace/);

    const resources = await client.request('resources/list', {});
    assert.ok(resources.resources.some((r) => r.uri === 'codex://runs'));
    const readRes = await client.request('resources/read', { uri: `codex://runs/${run1.job_id}/trace.md` });
    assert.match(readRes.contents[0].text, /Codex Execution Trace/);

    // 9. Cross-restart persistence check
    await client.close();
    client = new McpTestClient(env);
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client-2', version: '1.0.0' },
    });
    client.notify('notifications/initialized', {});

    const historyAfterRestart = await client.callTool('codex_trace', { action: 'history', limit: 20 });
    assert.ok(historyAfterRestart.runs.some((r) => r.job_id === run1.job_id));
    assert.ok(historyAfterRestart.runs.some((r) => r.job_id === sliceA.job_id));

    const searchAfterRestart = await client.callTool('codex_trace', {
      action: 'search',
      query: 'SCENARIO_SLICE_A',
      scope: 'prompt',
    });
    assert.ok(searchAfterRestart.count >= 1);

    // 10. Context Pressure Guard high-pressure check
    const highPress = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_HIGH_PRESSURE test pressure guard',
    });
    assert.equal(highPress.context_metrics.pressure_level, 'high');
    assert.equal(highPress.context_metrics.recommendation, 'rotate_to_fresh_thread');
    assert.ok(highPress.context_metrics.handover_seed);

    // 11. AppServerBackend: run -> steer -> compact -> wait
    const appJob = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_STEERABLE test app-server',
      backend: 'app-server',
      wait_seconds: 0,
    });
    assert.ok(['running', 'queued'].includes(appJob.status), `unexpected status: ${appJob.status}`);
    await new Promise((r) => setTimeout(r, 250));
    const steered = await client.callTool('codex_manage', {
      action: 'steer',
      job_id: appJob.job_id,
      message: 'use strict mode',
    });
    assert.equal(steered.steered, true);
    const compacted = await client.callTool('codex_manage', {
      action: 'compact',
      job_id: appJob.job_id,
    });
    assert.equal(compacted.compacted, true);

    const appWaited = await client.callTool('codex_wait', {
      job_ids: [appJob.job_id],
      mode: 'all',
      timeout_seconds: 15,
    });
    const appDone = appWaited.jobs[0];
    assert.equal(appDone.status, 'completed');
    assert.match(appDone.handback.summary, /use strict mode/);
    assert.ok(appDone.context_metrics.turn_tokens.input_tokens === 1500);

    // 12. AppServerBackend interrupt on slow job
    const slowApp = await client.callTool('codex_run', {
      cwd: repoDir,
      goal: 'SCENARIO_SLOW test app-server interrupt',
      backend: 'app-server',
      wait_seconds: 0,
    });
    await new Promise((r) => setTimeout(r, 250));
    const intr = await client.callTool('codex_manage', {
      action: 'interrupt',
      job_id: slowApp.job_id,
    });
    assert.equal(intr.status, 'cancelled');

    // 13. Without roots/list advertised: relative '.' or omitted cwd must return clear error
    const relErr = await client.request('tools/call', {
      name: 'codex_run',
      arguments: { cwd: '.', goal: 'SCENARIO_SUCCESS should reject relative cwd' },
    });
    assert.equal(relErr.isError, true);
    assert.match(relErr.content[0].text, /absolute path/);

    const omitErr = await client.request('tools/call', {
      name: 'codex_run',
      arguments: { goal: 'SCENARIO_SUCCESS should reject omitted cwd' },
    });
    assert.equal(omitErr.isError, true);
    assert.match(omitErr.content[0].text, /Unable to determine Antigravity workspace directory/);

    // 14. With roots/list advertised: '.' and omitted cwd resolve to host root (NOT MCP server process.cwd()),
    //     and mismatched cwd emits host_facts.cwd_mismatch_warning
    await client.close();
    client = new McpTestClient(env, {
      roots: [{ uri: pathToFileURL(repoDir).href, name: 'active-workspace' }],
    });
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: 'roots-client', version: '1.0.0' },
    });
    client.notify('notifications/initialized', {});

    const dotRun = await client.callTool('codex_run', {
      cwd: '.',
      workspace_mode: 'inherit',
      goal: 'SCENARIO_SUCCESS resolved from roots/list dot',
    });
    assert.equal(path.resolve(dotRun.cwd), path.resolve(repoDir));
    assert.equal(dotRun.host_facts.cwd_mismatch_warning, undefined);

    const omitRun = await client.callTool('codex_run', {
      workspace_mode: 'inherit',
      goal: 'SCENARIO_SUCCESS resolved from roots/list omitted',
    });
    assert.equal(path.resolve(omitRun.cwd), path.resolve(repoDir));

    const otherDir = path.join(tmpRoot, 'other-dir');
    fs.mkdirSync(otherDir, { recursive: true });
    const mismatchRun = await client.callTool('codex_run', {
      cwd: otherDir,
      goal: 'SCENARIO_SUCCESS mismatched cwd warning',
    });
    assert.match(mismatchRun.host_facts.cwd_mismatch_warning, /outside Antigravity host workspace/);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    } catch {
      // ignore Windows EBUSY cleanup on temp dir
    }
  }
});
