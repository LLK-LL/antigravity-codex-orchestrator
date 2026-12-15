import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { HostConversationTracker, parsePbtxtAnnotation } from '../server/host-conversation.mjs';
import { handleHookEvent } from '../hooks/orchestrator-guard.mjs';
import { JobManager } from '../server/job-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const MOCK_CODEX = path.join(__dirname, 'mock-batch-codex.mjs');

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const trackersToClose = [];
afterEach(() => {
  while (trackersToClose.length > 0) {
    try {
      trackersToClose.pop()?.close?.();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore
    }
  }
});

describe('parsePbtxtAnnotation & HostConversationTracker', () => {
  it('parses ASCII, UTF-8, octal-escaped Chinese titles, archived flag, and ignores nested side_question_titles', () => {
    const ascii = parsePbtxtAnnotation(
      'title:"Workspace Code Review" last_user_view_time:{seconds:1797340991 nanos:528000000} side_question_titles:{key:"x" value:"Nested Title"}',
    );
    assert.equal(ascii.title, 'Workspace Code Review');
    assert.equal(ascii.archived, false);
    assert.equal(ascii.viewMs, 1797340991528);

    const directUtf8 = parsePbtxtAnnotation(
      'title:"多代理架构分析" archived:true last_user_view_time:{seconds:1797340000 nanos:0}',
    );
    assert.equal(directUtf8.title, '多代理架构分析');
    assert.equal(directUtf8.archived, true);
    assert.equal(directUtf8.viewMs, 1797340000000);

    // Octal UTF-8 for "中文标题"
    const octalBuf = Buffer.from('中文标题', 'utf8');
    const octalStr = Array.from(octalBuf)
      .map((b) => '\\' + b.toString(8).padStart(3, '0'))
      .join('');
    const octalParsed = parsePbtxtAnnotation(
      `title:"${octalStr}" last_user_view_time:{seconds:1797340100 nanos:0}`,
    );
    assert.equal(octalParsed.title, '中文标题');
  });

  it('disambiguates 250ms departing+arriving burst, skips archived, and respects resolution priority', async () => {
    const rootDir = makeTempDir('host-conv-');
    const stateDir = path.join(rootDir, 'state');
    const annDir = path.join(rootDir, 'annotations');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(annDir, { recursive: true });

    fs.writeFileSync(
      path.join(annDir, 'conv_A.pbtxt'),
      'title:"Chat A" last_user_view_time:{seconds:1797341000 nanos:0}',
      'utf8',
    );
    fs.writeFileSync(
      path.join(annDir, 'conv_archived.pbtxt'),
      'title:"Archived" archived:true last_user_view_time:{seconds:1797349999 nanos:0}',
      'utf8',
    );

    let changeEvents = 0;
    const tracker = new HostConversationTracker({
      stateDir,
      annotationsDir: annDir,
      env: {},
      onActiveChange: () => {
        changeEvents += 1;
      },
    });
    trackersToClose.push(tracker);

    const first = tracker.getActiveConversation();
    assert.equal(first.conversation_id, 'conv_A');
    assert.equal(first.title, 'Chat A');
    assert.equal(first.source, 'annotations');

    // Simulate departing conv_A + arriving conv_B within 250ms where conv_A has slightly newer or equal viewMs
    fs.writeFileSync(
      path.join(annDir, 'conv_A.pbtxt'),
      'title:"Chat A" last_user_view_time:{seconds:1797341100 nanos:200000000}',
      'utf8',
    );
    fs.writeFileSync(
      path.join(annDir, 'conv_B.pbtxt'),
      'title:"Chat B" last_user_view_time:{seconds:1797341100 nanos:100000000}',
      'utf8',
    );

    // Wait >250ms throttle window for rescan
    await new Promise((r) => setTimeout(r, 270));
    const switched = tracker.getActiveConversation();
    assert.equal(switched.conversation_id, 'conv_B');
    assert.equal(switched.title, 'Chat B');

    // Priority: explicit > mcp_meta > annotations
    const explicit = tracker.getActiveConversation({
      explicitConversationId: 'conv_A',
      callMeta: { meta: { conversationId: 'conv_B' } },
    });
    assert.equal(explicit.conversation_id, 'conv_A');
    assert.equal(explicit.source, 'explicit');

    const fromMeta = tracker.getActiveConversation({
      callMeta: { meta: { rootConversationId: 'conv_A' } },
    });
    assert.equal(fromMeta.conversation_id, 'conv_A');
    assert.equal(fromMeta.source, 'mcp_meta');
    assert.ok(changeEvents >= 0);
  });
});

describe('orchestrator-guard.mjs conversation plumbing', () => {
  it('records host-context.json on non-orchestrator turns and injects host_conversation_id via overwrite', () => {
    const rootDir = makeTempDir('guard-conv-');
    const stateDir = path.join(rootDir, 'mcp-state');
    const guardDir = path.join(rootDir, 'guard-state');
    const env = {
      ...process.env,
      CODEX_MCP_STATE_DIR: stateDir,
      CODEX_ORCHESTRATOR_GUARD_STATE_DIR: guardDir,
    };

    // Normal turn (not /codex-orchestrator): SessionStart + PreInvocation should record host-context.json
    const ss = handleHookEvent(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv_main_1',
        cwd: rootDir,
      },
      { env },
    );
    assert.deepEqual(ss, {});

    const preInv = handleHookEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: 'conv_main_1',
        lastUserInput: 'Normal chat question',
      },
      { env },
    );
    assert.deepEqual(preInv, {});

    // Direct tool call overwrite
    const preDirect = handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_main_1',
        lastUserInput: 'Open inspector',
        toolCall: { name: 'codex_open_inspector', args: {} },
      },
      { env },
    );
    assert.equal(preDirect.decision, 'allow');
    assert.deepEqual(preDirect.overwrite, { host_conversation_id: 'conv_main_1' });

    // call_mcp_tool with object Arguments
    const preMcpObj = handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_main_1',
        lastUserInput: '/codex-orchestrator run batch',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'codex-orchestrator_codex-orchestrator',
            ToolName: 'codex_batch',
            Arguments: { cwd: rootDir, tasks: [{ goal: 'A' }] },
          },
        },
      },
      { env },
    );
    assert.equal(preMcpObj.decision, 'allow');
    assert.equal(preMcpObj.overwrite.Arguments.host_conversation_id, 'conv_main_1');

    // call_mcp_tool with JSON-string Arguments
    const preMcpStr = handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_main_1',
        lastUserInput: '/codex-orchestrator run',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'codex-orchestrator_codex-orchestrator',
            ToolName: 'codex_run',
            Arguments: JSON.stringify({ cwd: rootDir, goal: 'B' }),
          },
        },
      },
      { env },
    );
    assert.equal(preMcpStr.decision, 'allow');
    assert.equal(typeof preMcpStr.overwrite.Arguments, 'string');
    assert.equal(JSON.parse(preMcpStr.overwrite.Arguments).host_conversation_id, 'conv_main_1');

    // Preserves caller-provided host_conversation_id
    const preExplicit = handleHookEvent(
      {
        hookEventName: 'PreToolUse',
        conversationId: 'conv_main_1',
        lastUserInput: '/codex-orchestrator run',
        toolCall: {
          name: 'codex_run',
          args: { cwd: rootDir, goal: 'C', host_conversation_id: 'conv_custom' },
        },
      },
      { env },
    );
    assert.equal(preExplicit.decision, 'allow');
    assert.equal(preExplicit.overwrite, undefined);
  });
});

describe('JobManager & TraceStore conversation isolation and multi-subagent UI payloads', () => {
  it('isolates batches/runs by main conversation, preserves worker_index order, and detects conversation switches', async () => {
    const rootDir = makeTempDir('jm-scope-');
    const stateDir = path.join(rootDir, 'state');
    const annDir = path.join(rootDir, 'annotations');
    const workDir = path.join(rootDir, 'work');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(annDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const jm = new JobManager({
      codexBin: MOCK_CODEX,
      stateDir,
      annotationsDir: annDir,
      hostTracker: new HostConversationTracker({ stateDir, annotationsDir: annDir, env: {} }),
      defaultLeanMode: false,
      spawnStaggerMs: 0,
    });
    trackersToClose.push(jm);

    // 1. Legacy unscoped run (before any .pbtxt annotations exist)
    const legacyRun = await jm.dispatchRun({
      cwd: workDir,
      goal: 'Legacy unscoped run',
      role: 'explorer',
    });

    fs.writeFileSync(
      path.join(annDir, 'conv_A.pbtxt'),
      'title:"Main Chat A" last_user_view_time:{seconds:1797342000 nanos:0}',
      'utf8',
    );
    fs.writeFileSync(
      path.join(annDir, 'conv_B.pbtxt'),
      'title:"Main Chat B" last_user_view_time:{seconds:1797341000 nanos:0}',
      'utf8',
    );

    // 2. 3-worker batch in conv_A
    const batchA = await jm.dispatchBatch({
      cwd: workDir,
      title: 'Team A Audit',
      host_conversation_id: 'conv_A',
      tasks: [
        { id: 'w1', worker_name: 'Explorer Alpha', role: 'explorer', goal: 'Explore A1' },
        { id: 'w2', worker_name: 'Auditor Beta', role: 'auditor', goal: 'Audit A2' },
        { id: 'w3', worker_name: 'Verifier Gamma', role: 'verifier', goal: 'Verify A3', depends_on: ['w1'] },
      ],
      wait_mode: 'all',
      timeout_seconds: 30,
    });

    // 3. 2-worker batch in conv_B
    const batchB = await jm.dispatchBatch({
      cwd: workDir,
      title: 'Team B Audit',
      host_conversation_id: 'conv_B',
      tasks: [
        { id: 'b1', worker_name: 'Worker B1', role: 'explorer', goal: 'Explore B1' },
        { id: 'b2', worker_name: 'Worker B2', role: 'auditor', goal: 'Audit B2' },
      ],
      wait_mode: 'all',
      timeout_seconds: 30,
    });

    // Verify conv_A scoping hides conv_B and legacy
    const pollA = await jm.uiPollStream({
      scope: 'current',
      host_conversation_id: 'conv_A',
      since_rev: 0,
      wait_ms: 0,
    });
    assert.equal(pollA.structuredContent.threads.length, 3);
    assert.equal(pollA.structuredContent.batches.length, 1);
    assert.equal(pollA.structuredContent.batches[0].batch_id, batchA.batch_id);
    assert.deepEqual(
      pollA.structuredContent.batches[0].workers.map((w) => [w.worker_index, w.worker_name, w.role]),
      [
        [0, 'Explorer Alpha', 'explorer'],
        [1, 'Auditor Beta', 'auditor'],
        [2, 'Verifier Gamma', 'verifier'],
      ],
    );
    assert.ok(pollA.structuredContent.batches[0].workers.every((w) => typeof w.handback_summary === 'string' && w.handback_summary.length > 0));
    assert.ok(!pollA.structuredContent.threads.some((t) => t.latest_job_id === legacyRun.job_id));
    assert.ok(!pollA.structuredContent.threads.some((t) => t.batch_id === batchB.batch_id));

    // Verify empty conversation does NOT leak conv_A job_id
    const pollEmpty = await jm.uiPollStream({
      scope: 'current',
      host_conversation_id: 'conv_empty',
      job_id: batchA.jobs[0].job_id,
      since_rev: 0,
      wait_ms: 0,
    });
    assert.equal(pollEmpty.structuredContent.threads.length, 0);
    assert.equal(pollEmpty.structuredContent.batches.length, 0);
    assert.equal(pollEmpty.structuredContent.conversation.empty, true);

    // Verify selecting each individual worker in batchA shows its own distinct dialogue
    for (const j of batchA.jobs) {
      const workerPoll = await jm.uiPollStream({
        scope: 'current',
        host_conversation_id: 'conv_A',
        job_id: j.job_id,
        since_rev: 0,
        wait_ms: 0,
      });
      assert.equal(workerPoll.structuredContent.conversation.turns.length, 1);
      assert.equal(workerPoll.structuredContent.conversation.turns[0].job_id, j.job_id);
      assert.equal(workerPoll.structuredContent.conversation.turns[0].worker_name, j.worker_name);
    }

    // Verify conversation switch detection when since_rev === server_rev
    fs.writeFileSync(
      path.join(annDir, 'conv_B.pbtxt'),
      'title:"Main Chat B" last_user_view_time:{seconds:1797343000 nanos:0}',
      'utf8',
    );
    await new Promise((r) => setTimeout(r, 270));
    const switchedPoll = await jm.uiPollStream({
      scope: 'current',
      current_conversation_id: 'conv_A',
      since_rev: jm._uiRev,
      wait_ms: 0,
    });
    assert.equal(switchedPoll.structuredContent.changed, true);
    assert.equal(switchedPoll.structuredContent.active_conversation.conversation_id, 'conv_B');
    assert.equal(switchedPoll.structuredContent.threads.length, 2);
    assert.equal(switchedPoll.structuredContent.batches[0].batch_id, batchB.batch_id);

    // Verify scope='all' returns all 6 threads + conversations summary including __legacy__
    const allRes = jm.uiListThreads({ scope: 'all' });
    assert.equal(allRes.structuredContent.threads.length, 6);
    const convIds = allRes.structuredContent.conversations.map((c) => c.conversation_id);
    assert.ok(convIds.includes('conv_A'));
    assert.ok(convIds.includes('conv_B'));
    assert.ok(convIds.includes('__legacy__'));
  });
});

describe('ui/inspector.html syntax & structure', () => {
  it('parses inline script cleanly with node:vm and includes scoping & multi-agent elements', () => {
    const htmlPath = path.join(PROJECT_ROOT, 'ui', 'inspector.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(match && match[1], 'Expected inline <script> in inspector.html');

    // Compile script syntax without executing browser DOM
    new vm.Script(match[1], { filename: 'inspector.html' });

    for (const requiredId of [
      'btnScopeCurrent',
      'btnScopeAll',
      'convContextPill',
      'convFilterSelect',
      'teamStrip',
      'sidebarBackdrop',
      'btnCloseSidebar',
    ]) {
      assert.ok(html.includes(`id="${requiredId}"`), `Missing element id="${requiredId}"`);
    }
    assert.ok(!html.includes('@media (max-width: 739px)'), 'Old 739px overlay media query should be removed');
    assert.ok(html.includes('@media (max-width: 519px)'), 'Expected 519px drawer media query');
    assert.ok(html.includes('overview-grid'));
    assert.ok(html.includes('agent-banner'));
  });
});
