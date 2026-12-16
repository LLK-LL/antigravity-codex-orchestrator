import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clearLeanSyncCache, syncLeanCodexHome } from '../server/lean-home.mjs';
import { handleHookEvent } from '../hooks/orchestrator-guard.mjs';
import { appendGitSafeDirectoriesEnv } from '../server/backends/exec-backend.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const MOCK_CODEX = path.join(__dirname, 'mock-batch-codex.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearLeanSyncCache();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('Lean home atomic sync & cache', () => {
  it('handles 8 concurrent syncLeanCodexHome calls cleanly without corruption', async () => {
    const srcHome = makeTempDir('lean-src-');
    const dstHome = makeTempDir('lean-dst-');
    fs.writeFileSync(path.join(srcHome, 'config.toml'), 'model = "gpt-test"\n[mcp_servers.heavy]\nurl = "x"\n', 'utf8');
    fs.writeFileSync(path.join(srcHome, 'auth.json'), '{"token":"abc"}', 'utf8');

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        Promise.resolve().then(() => syncLeanCodexHome({ sourceCodexHome: srcHome, leanCodexHome: dstHome, skipIfFreshMs: 5000 })),
      ),
    );

    assert.equal(results.length, 8);
    assert.ok(fs.readFileSync(path.join(dstHome, 'config.toml'), 'utf8').includes('model = "gpt-test"'));
    assert.equal(fs.readFileSync(path.join(dstHome, 'auth.json'), 'utf8'), '{"token":"abc"}');
  });
});

describe('orchestrator-guard.mjs batch lifecycle', () => {
  it('encourages codex_batch, tracks async batch/run pending state, and unlocks after codex_wait', () => {
    const guardDir = makeTempDir('guard-state-');
    const env = { ...process.env, CODEX_ORCHESTRATOR_GUARD_STATE_DIR: guardDir };
    const common = {
      conversationId: 'conv_test_1',
      lastUserInput: '/codex-orchestrator audit all modules',
    };

    const preInv = handleHookEvent({ ...common, hookEventName: 'PreInvocation', invocationNum: 0 }, { env });
    const sysMsg = preInv.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(sysMsg.includes('codex_batch'));

    const allowBatch = handleHookEvent(
      { ...common, hookEventName: 'PreToolUse', toolCall: { name: 'codex_batch', args: { cwd: '/tmp', tasks: [] } } },
      { env },
    );
    assert.equal(allowBatch.decision, 'allow');

    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_batch', args: { wait_mode: 'none' } },
        toolResponse: JSON.stringify({
          batch_id: 'batch_123',
          status: 'running',
          all_done: false,
          still_running: ['job_a', 'job_b'],
        }),
      },
      { env },
    );

    const blockedLocal = handleHookEvent(
      { ...common, hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { Path: '/tmp/foo.js' } } },
      { env },
    );
    assert.equal(blockedLocal.decision, 'deny');

    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_wait', args: { batch_id: 'batch_123' } },
        toolResponse: JSON.stringify({ batch_id: 'batch_123', all_done: true, still_running: [] }),
      },
      { env },
    );

    const allowAfterWait = handleHookEvent(
      { ...common, hookEventName: 'PreToolUse', toolCall: { name: 'read_file', args: { Path: '/tmp/foo.js' } } },
      { env },
    );
    assert.equal(allowAfterWait.decision, 'allow');

    const stopRes = handleHookEvent({ ...common, hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' }, { env });
    assert.equal(stopRes.decision, 'allow');
  });

  it('exempts spilled step output files, exposes batch_id in deny reason, and captures batch_id from index fallback', () => {
    const guardDir = makeTempDir('guard-spilled-state-');
    const mcpStateDir = makeTempDir('guard-mcp-state-');
    const env = {
      ...process.env,
      CODEX_ORCHESTRATOR_GUARD_STATE_DIR: guardDir,
      CODEX_MCP_STATE_DIR: mcpStateDir,
    };
    const common = {
      conversationId: 'conv_spilled_1',
      lastUserInput: '/codex-orchestrator fix issues',
    };

    handleHookEvent({ ...common, hookEventName: 'PreInvocation', invocationNum: 0 }, { env });

    const startedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(mcpStateDir, 'index.jsonl'),
      JSON.stringify({
        job_id: 'job_spill_1',
        batch_id: 'batch_spill_99',
        status: 'running',
        server_pid: process.pid,
        started_at: startedAt,
        cwd: 'h:/repo',
      }) + '\n',
      'utf8',
    );

    // Simulate PostToolUse when toolResponse was spilled/omitted
    handleHookEvent(
      {
        ...common,
        hookEventName: 'PostToolUse',
        toolCall: { name: 'codex_batch', args: { cwd: 'h:/repo', tasks: [] } },
      },
      { env },
    );

    // Reading Antigravity's spilled step output file must be allowed
    const allowSpilled = handleHookEvent(
      {
        ...common,
        hookEventName: 'PreToolUse',
        toolCall: {
          name: 'read_file',
          args: { Path: 'C:\\Users\\Admin\\.gemini\\antigravity\\brain\\conv\\.system_generated\\steps\\118\\output.txt' },
        },
      },
      { env },
    );
    assert.equal(allowSpilled.decision, 'allow');

    // Reading other files is still denied, and the reason includes the pending batch_id
    const denyOther = handleHookEvent(
      {
        ...common,
        hookEventName: 'PreToolUse',
        toolCall: { name: 'read_file', args: { Path: '/tmp/foo.js' } },
      },
      { env },
    );
    assert.equal(denyOther.decision, 'deny');
    assert.ok(denyOther.reason.includes('batch_spill_99'), `Expected batch_id in reason: ${denyOther.reason}`);
  });
});

describe('appendGitSafeDirectoriesEnv', () => {
  it('preserves existing GIT_CONFIG_COUNT, normalizes slashes, and deduplicates paths', () => {
    const out = appendGitSafeDirectoriesEnv(
      {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'safe.directory',
        GIT_CONFIG_VALUE_0: 'C:/Existing/Repo',
      },
      ['C:\\Existing\\Repo', 'H:\\mpm\\WP-DYNAC-RE', 'H:/mpm/WP-DYNAC-RE'],
      'win32',
    );
    assert.equal(out.GIT_CONFIG_COUNT, '2');
    assert.equal(out.GIT_CONFIG_KEY_1, 'safe.directory');
    assert.equal(out.GIT_CONFIG_VALUE_1, 'H:/mpm/WP-DYNAC-RE');
  });
});

describe('MCP stdio E2E with codex_batch & codex_integrate', () => {
  it('registers 11 model-visible tools + 4 app-only tools and executes codex_batch end-to-end', async () => {
    const stateDir = makeTempDir('mcp-e2e-state-');
    const workDir = makeTempDir('mcp-e2e-work-');
    const serverPath = path.join(PLUGIN_ROOT, 'server', 'index.mjs');

    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        CODEX_BIN: MOCK_CODEX,
        CODEX_MCP_STATE_DIR: stateDir,
        CODEX_MCP_LEAN_MODE: 'false',
        CODEX_MCP_SPAWN_STAGGER_MS: '10',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const pending = new Map();
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
      const initRes = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      assert.equal(initRes.serverInfo.version, pkg.version);

      const listRes = await rpc(2, 'tools/list', {});
      assert.equal(listRes.tools.length, 15);
      const names = listRes.tools.map((t) => t.name);
      assert.ok(names.includes('codex_batch'));
      assert.ok(names.includes('codex_integrate'));

      const batchCall = await rpc(3, 'tools/call', {
        name: 'codex_batch',
        arguments: {
          cwd: workDir,
          title: 'E2E Batch',
          tasks: [
            { id: 'e1', role: 'explorer', goal: 'Explore A' },
            { id: 'e2', role: 'auditor', goal: 'Audit B' },
          ],
          wait_mode: 'all',
          timeout_seconds: 20,
        },
      });
      const batchObj = JSON.parse(batchCall.content[0].text);
      assert.equal(batchObj.all_done, true);
      assert.equal(batchObj.counts.completed, 2);

      const uiThreads = await rpc(4, 'tools/call', { name: 'codex_ui_list_threads', arguments: {} });
      assert.ok(Array.isArray(uiThreads.structuredContent.batches));
      assert.equal(uiThreads.structuredContent.batches.length, 1);
    } finally {
      child.kill();
    }
  });
});
