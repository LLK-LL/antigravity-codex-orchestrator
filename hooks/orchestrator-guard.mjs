#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeConversationId, writeHostContextUpdate } from '../server/host-conversation.mjs';

const __filename = fileURLToPath(import.meta.url);

const CODEX_DISPATCH_RE = /(?:^|_)codex_(run|batch|continue|fork|review)$/i;
const CODEX_CONTROL_RE = /(?:^|_)codex_(wait|status|manage|trace|integrate)$/i;
const CODEX_UI_EXEMPT_RE = /(?:^|_)codex_(?:open_inspector|ui_[a-z0-9_]+)$/i;
const EXEMPT_META_TOOLS = new Set([
  'update_focus',
  'update_steps',
  'ask_question',
  'exit_plan_mode',
  'list_resources',
  'read_resource',
  'manage_task',
  'schedule',
]);
const LOCAL_WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const LOCAL_EXPLORE_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
  'run_command',
  'invoke_subagent',
  'run_workflow',
]);
const AGY_DART_EXPLORE_RE = /(?:^|_)(?:batch_search|read_slices|run_checks|ctx_execute|ctx_index|ctx_search|ctx_batch|ctx_resume)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/i;
const EXEMPT_SKILL_RE = /(?:^|[\\/])skills[\\/]codex-orchestrator[\\/]SKILL\.md$/i;
const EXEMPT_MCP_SCHEMA_RE = /(?:^|[\\/])mcp[\\/]codex-orchestrator_codex-orchestrator[\\/][^\\/]+\.json$/i;
const EXEMPT_STEP_OUTPUT_RE = /(?:^|[\\/])\.system_generated[\\/]steps[\\/]\d+[\\/]output\.txt$/i;

function normalizeInputText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/^\s*<USER_REQUEST>\s*/i, '').trim();
}

export function isCodexOrchestratorTurn(lastUserInput) {
  const cleaned = normalizeInputText(lastUserInput);
  if (!cleaned) return false;
  return /^(?:@\[[^\]]+\]\s*)*\/codex-orchestrator(?=$|[\s:,;!?。，！？])/i.test(cleaned);
}

function parsePositiveInt(raw, fallback, allowZero = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (allowZero ? parsed < 0 : parsed <= 0) return fallback;
  return parsed;
}

export function resolveGuardConfig(env = process.env) {
  const rawGuard = String(env.CODEX_ORCHESTRATOR_GUARD ?? '').trim().toLowerCase();
  const enabled = rawGuard !== '0' && rawGuard !== 'false';
  const rawGate = String(env.CODEX_MCP_REVIEW_GATE ?? 'lean').trim().toLowerCase();
  const reviewGateMode = ['off', 'lean', 'strict'].includes(rawGate) ? rawGate : 'lean';
  const rawHumanApprove = String(env.CODEX_ORCHESTRATOR_HUMAN_APPROVE_INTEGRATE ?? '').trim().toLowerCase();
  const humanApproveIntegrate = rawHumanApprove === '1' || rawHumanApprove === 'true';
  return {
    enabled,
    reviewGateMode,
    stopReviewBlockCap: parsePositiveInt(env.CODEX_ORCHESTRATOR_STOP_BLOCK_CAP, 1, true),
    humanApproveIntegrate,
    maxPreInvocations: parsePositiveInt(env.CODEX_ORCHESTRATOR_MAX_PRE_INVOCATIONS, 2, false),
    maxOrientationCalls: parsePositiveInt(env.CODEX_ORCHESTRATOR_MAX_ORIENTATION_CALLS, 4, false),
    maxPreImages: parsePositiveInt(env.CODEX_ORCHESTRATOR_MAX_PRE_IMAGES, 2, true),
    maxPostImages: parsePositiveInt(env.CODEX_ORCHESTRATOR_MAX_POST_IMAGES, 4, true),
  };
}

function parseMaybeJson(val) {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

function stripHostNamespace(rawToolName) {
  const s = String(rawToolName || '').trim();
  const colonIdx = s.lastIndexOf(':');
  return (colonIdx >= 0 ? s.slice(colonIdx + 1) : s).toLowerCase();
}

function stripSurroundingQuotes(val) {
  if (typeof val !== 'string') return '';
  let p = val.trim();
  while ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1).trim();
  }
  return p;
}

function extractTargetPath(args = {}) {
  const raw =
    args.Path ??
    args.path ??
    args.AbsolutePath ??
    args.TargetFile ??
    args.file_path ??
    '';
  return stripSurroundingQuotes(String(raw));
}

export function classifyToolCall(toolCall = {}) {
  const bareTool = stripHostNamespace(toolCall?.name || toolCall?.tool_name || '');
  const args = parseMaybeJson(toolCall?.args ?? toolCall?.arguments ?? toolCall?.tool_input);

  if (bareTool === 'call_mcp_tool') {
    const serverName = String(args.ServerName ?? args.serverName ?? '').toLowerCase();
    const mcpTool = stripHostNamespace(args.ToolName ?? args.toolName ?? '');
    const mcpArgs = parseMaybeJson(args.Arguments ?? args.arguments);

    if (CODEX_DISPATCH_RE.test(mcpTool) || (serverName.includes('codex-orchestrator') && CODEX_DISPATCH_RE.test(mcpTool))) {
      const suffix = mcpTool.match(CODEX_DISPATCH_RE)?.[1] || 'run';
      return { category: 'codex_dispatch', toolName: `codex_${suffix}`, bareTool, mcpArgs };
    }
    if (CODEX_CONTROL_RE.test(mcpTool) || (serverName.includes('codex-orchestrator') && CODEX_CONTROL_RE.test(mcpTool))) {
      const suffix = mcpTool.match(CODEX_CONTROL_RE)?.[1] || 'status';
      return { category: 'codex_control', toolName: `codex_${suffix}`, bareTool, mcpArgs };
    }
    if (CODEX_UI_EXEMPT_RE.test(mcpTool)) {
      return { category: 'exempt_meta', toolName: mcpTool, bareTool, mcpArgs };
    }
    if (/(?:^|_)apply_edits$/i.test(mcpTool)) {
      return { category: 'local_write', toolName: mcpTool, bareTool, mcpArgs };
    }
    return { category: 'local_explore', toolName: mcpTool || bareTool, bareTool, mcpArgs };
  }

  if (CODEX_UI_EXEMPT_RE.test(bareTool)) {
    return { category: 'exempt_meta', toolName: bareTool, bareTool, mcpArgs: args };
  }

  if (CODEX_DISPATCH_RE.test(bareTool)) {
    const suffix = bareTool.match(CODEX_DISPATCH_RE)?.[1] || 'run';
    return { category: 'codex_dispatch', toolName: `codex_${suffix}`, bareTool, mcpArgs: args };
  }
  if (CODEX_CONTROL_RE.test(bareTool)) {
    const suffix = bareTool.match(CODEX_CONTROL_RE)?.[1] || 'status';
    return { category: 'codex_control', toolName: `codex_${suffix}`, bareTool, mcpArgs: args };
  }
  if (EXEMPT_META_TOOLS.has(bareTool)) {
    return { category: 'exempt_meta', toolName: bareTool, bareTool, mcpArgs: args };
  }
  if (bareTool === 'read_file' || bareTool === 'view_file') {
    const targetPath = extractTargetPath(args);
    if (
      targetPath &&
      (EXEMPT_SKILL_RE.test(targetPath) || EXEMPT_MCP_SCHEMA_RE.test(targetPath) || EXEMPT_STEP_OUTPUT_RE.test(targetPath))
    ) {
      return { category: 'exempt_meta', toolName: bareTool, bareTool, mcpArgs: args };
    }
    if (targetPath && IMAGE_EXT_RE.test(targetPath)) {
      return { category: 'image_read', toolName: bareTool, bareTool, mcpArgs: args };
    }
    return { category: 'local_explore', toolName: bareTool, bareTool, mcpArgs: args };
  }
  if (LOCAL_WRITE_TOOLS.has(bareTool) || /(?:^|_)apply_edits$/i.test(bareTool)) {
    return { category: 'local_write', toolName: bareTool, bareTool, mcpArgs: args };
  }
  if (LOCAL_EXPLORE_TOOLS.has(bareTool) || AGY_DART_EXPLORE_RE.test(bareTool)) {
    return { category: 'local_explore', toolName: bareTool, bareTool, mcpArgs: args };
  }

  return { category: 'exempt_meta', toolName: bareTool, bareTool, mcpArgs: args };
}

export function resolveStatePath(payload = {}, env = process.env) {
  let baseDir = '';
  if (typeof env.CODEX_ORCHESTRATOR_GUARD_STATE_DIR === 'string' && env.CODEX_ORCHESTRATOR_GUARD_STATE_DIR.trim()) {
    baseDir = env.CODEX_ORCHESTRATOR_GUARD_STATE_DIR.trim();
  } else if (typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()) {
    baseDir = path.join(payload.artifactDirectoryPath.trim(), 'scratch');
  } else if (typeof env.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.trim()) {
    baseDir = env.PLUGIN_DATA.trim();
  } else {
    baseDir = path.join(os.tmpdir(), 'codex-orchestrator-guard');
  }

  const rawConvId = String(payload.conversationId ?? payload.conversation_id ?? 'default').trim() || 'default';
  const safeConvId = rawConvId.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(baseDir, `.codex-orchestrator-guard-${safeConvId}.json`);
}

function readState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeState(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const content = JSON.stringify(state);
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {}
    if (err && (err.code === 'EPERM' || err.code === 'EXDEV')) {
      fs.writeFileSync(statePath, content, 'utf8');
    } else {
      throw err;
    }
  }
}

function createFreshState(inputHash, turnStartStep = 0) {
  return {
    active: true,
    inputHash,
    turnStartStep,
    turnStartedAtMs: Date.now(),
    currentInvocation: 0,
    orientationRounds: 0,
    lastOrientationInvocation: -1,
    dispatched: false,
    codexEngaged: false,
    asyncPending: false,
    codexCompleted: false,
    pendingJobIds: [],
    pendingBatchIds: [],
    batchJobs: {},
    exitedPlanMode: false,
    askedUser: false,
    orientationCalls: 0,
    preDispatchImages: 0,
    postDispatchImages: 0,
    lockedNoticeInjected: false,
    dispatchedTools: [],
    codexWriteTurn: false,
    trackedJobIds: [],
    inspectedPatchJobIds: [],
    stopReviewBlocks: 0,
  };
}

function isPreDispatchLocked(state, cfg, invocationNum) {
  const maxRawInvocations = cfg.maxPreInvocations + 2;
  const roundsExhausted =
    (state.orientationRounds || 0) >= cfg.maxPreInvocations &&
    (state.lastOrientationInvocation ?? -1) !== invocationNum;
  return (
    roundsExhausted ||
    (state.orientationCalls || 0) >= cfg.maxOrientationCalls ||
    invocationNum >= maxRawInvocations
  );
}

function recordOrientationRound(state) {
  if ((state.lastOrientationInvocation ?? -1) !== state.currentInvocation) {
    state.orientationRounds = (state.orientationRounds || 0) + 1;
    state.lastOrientationInvocation = state.currentInvocation;
  }
}

function resolveMcpStateDir(env = process.env) {
  if (typeof env.CODEX_MCP_STATE_DIR === 'string' && env.CODEX_MCP_STATE_DIR.trim()) {
    return env.CODEX_MCP_STATE_DIR.trim();
  }
  if (typeof env.CODEX_ORCHESTRATOR_GUARD_STATE_DIR === 'string' && env.CODEX_ORCHESTRATOR_GUARD_STATE_DIR.trim()) {
    return null;
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'codex-orchestrator-state');
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readIndexByJobId(mcpStateDir) {
  const byId = new Map();
  if (!mcpStateDir) return byId;
  try {
    const indexPath = path.join(mcpStateDir, 'index.jsonl');
    if (!fs.existsSync(indexPath)) return byId;
    const lines = fs.readFileSync(indexPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (rec?.job_id) byId.set(rec.job_id, rec);
      } catch {
        // ignore corrupt line
      }
    }
  } catch {
    // ignore index read errors
  }
  return byId;
}

function isRecordAliveRunning(rec) {
  if (!rec) return false;
  if (rec.status !== 'running' && rec.status !== 'queued') return false;
  if (rec.server_pid !== undefined && rec.server_pid !== null && !isPidAlive(rec.server_pid)) {
    return false;
  }
  return true;
}

function findRunningJobEntriesInIndex(mcpStateDir, { jobIds = null, sinceMs = null, cwd = null } = {}) {
  const byId = readIndexByJobId(mcpStateDir);
  if (byId.size === 0) return [];
  if (Array.isArray(jobIds) && jobIds.length > 0) {
    return jobIds
      .map((id) => byId.get(id))
      .filter((rec) => isRecordAliveRunning(rec))
      .map((rec) => ({ job_id: rec.job_id, batch_id: rec.batch_id || null }));
  }
  const normCwd = cwd ? (process.platform === 'win32' ? path.resolve(cwd).toLowerCase() : path.resolve(cwd)) : null;
  const running = [];
  for (const rec of byId.values()) {
    if (!isRecordAliveRunning(rec)) continue;
    if (sinceMs !== null) {
      const started = Date.parse(rec.started_at || '');
      if (!Number.isFinite(started) || started < sinceMs - 5000) continue;
    }
    if (normCwd && rec.cwd && rec.workspace_mode !== 'worktree') {
      const recCwd = process.platform === 'win32' ? path.resolve(rec.cwd).toLowerCase() : path.resolve(rec.cwd);
      if (recCwd !== normCwd) continue;
    }
    running.push({ job_id: rec.job_id, batch_id: rec.batch_id || null });
  }
  return running;
}

function findRunningJobsInIndex(mcpStateDir, opts = {}) {
  return findRunningJobEntriesInIndex(mcpStateDir, opts).map((e) => e.job_id);
}

function findSettledJobIdsInIndex(mcpStateDir, jobIds = []) {
  const settled = new Set();
  if (!mcpStateDir || !Array.isArray(jobIds) || jobIds.length === 0) return settled;
  const byId = readIndexByJobId(mcpStateDir);
  for (const id of jobIds) {
    const rec = byId.get(id);
    if (!rec) continue;
    if (!isRecordAliveRunning(rec)) {
      settled.add(id);
    }
  }
  return settled;
}

function syncPendingBatches(state) {
  const pendingSet = new Set(Array.isArray(state.pendingJobIds) ? state.pendingJobIds : []);
  const batchJobs = state.batchJobs && typeof state.batchJobs === 'object' ? state.batchJobs : {};
  state.pendingBatchIds = (Array.isArray(state.pendingBatchIds) ? state.pendingBatchIds : []).filter((bid) => {
    const jobs = batchJobs[bid];
    if (!Array.isArray(jobs) || jobs.length === 0) return pendingSet.size > 0;
    const anyStillPending = jobs.some((id) => pendingSet.has(id));
    if (!anyStillPending) {
      delete batchJobs[bid];
    }
    return anyStillPending;
  });
}

function extractResponseRunningStatus(payload = {}) {
  const raw = payload.toolResponse ?? payload.tool_response ?? payload.result ?? payload.output;
  if (raw === undefined || raw === null) return null;
  let obj = typeof raw === 'string' ? parseMaybeJson(raw) : raw && typeof raw === 'object' ? raw : null;
  if (obj && Array.isArray(obj.content) && obj.content[0]?.text) {
    const inner = parseMaybeJson(obj.content[0].text);
    if (inner && Object.keys(inner).length > 0) obj = inner;
  }
  if (!obj || Object.keys(obj).length === 0) return null;
  if (obj.status === 'running' || obj.status === 'queued') {
    const jobIds = Array.isArray(obj.still_running)
      ? obj.still_running
      : obj.job_id
        ? [obj.job_id]
        : [];
    return {
      running: true,
      jobIds,
      batchId: obj.batch_id || null,
    };
  }
  if (obj.all_done === false && Array.isArray(obj.still_running)) {
    return {
      running: true,
      jobIds: obj.still_running,
      batchId: obj.batch_id || null,
    };
  }
  if (obj.all_done === true || (typeof obj.status === 'string' && obj.status !== 'running' && obj.status !== 'queued')) {
    return {
      running: false,
      jobIds: [],
      batchId: obj.batch_id || null,
    };
  }
  return null;
}

function isLatestTranscriptStepSystemMessage(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return false;
  try {
    if (!fs.existsSync(transcriptPath)) return false;
    const stat = fs.statSync(transcriptPath);
    if (!stat.size) return false;
    const readSize = Math.min(stat.size, 65536);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString('utf8').trimEnd();
    const lastNl = text.lastIndexOf('\n');
    const lastLine = (lastNl >= 0 ? text.slice(lastNl + 1) : text).trim();
    if (!lastLine) return false;
    const entry = JSON.parse(lastLine);
    return String(entry?.type || '').toUpperCase() === 'SYSTEM_MESSAGE';
  } catch {
    return false;
  }
}

function passThroughResponse(eventName) {
  if (eventName === 'PreToolUse' || eventName === 'Stop') {
    return { decision: 'allow' };
  }
  return {};
}

function extractEventName(payload = {}, options = {}) {
  const raw = options.eventName ?? payload.hookEventName ?? payload.hook_event_name ?? '';
  return String(raw).trim();
}

function extractLastUserInput(payload = {}) {
  const raw = payload.lastUserInput ?? payload.last_user_input ?? payload.common?.lastUserInput ?? '';
  return typeof raw === 'string' ? raw : '';
}

function computeInputHash(lastUserInput) {
  return createHash('sha256').update(normalizeInputText(lastUserInput), 'utf8').digest('hex');
}

function extractHostConversationIds(payload = {}, env = process.env) {
  const payloadDirect = sanitizeConversationId(
    payload.conversationId ??
      payload.conversation_id ??
      payload.common?.conversationId ??
      payload.common?.conversation_id ??
      '',
  );
  const payloadRoot = sanitizeConversationId(
    payload.rootConversationId ??
      payload.root_conversation_id ??
      payload.parentConversationId ??
      payload.parent_conversation_id ??
      payload.common?.rootConversationId ??
      payload.common?.root_conversation_id ??
      payload.common?.parentConversationId ??
      payload.common?.parent_conversation_id ??
      '',
  );
  const directConvId = payloadDirect || sanitizeConversationId(env?.ANTIGRAVITY_CONVERSATION_ID ?? '');
  const rootConvId =
    payloadRoot ||
    (!payloadDirect
      ? sanitizeConversationId(env?.ANTIGRAVITY_ROOT_CONVERSATION_ID ?? env?.ANTIGRAVITY_PARENT_CONVERSATION_ID ?? '')
      : '');
  const mainConvId = rootConvId || directConvId;
  return {
    mainConvId,
    directConvId,
    isChild: Boolean(directConvId && mainConvId && directConvId !== mainConvId),
  };
}

function buildCodexConversationOverwrite(toolCall = {}, cls = {}, mainConvId = '') {
  if (!mainConvId) return null;
  if (sanitizeConversationId(cls.mcpArgs?.host_conversation_id || '')) return null;
  if (cls.bareTool === 'call_mcp_tool') {
    const rawArgs = toolCall?.args ?? toolCall?.arguments ?? toolCall?.tool_input;
    const argsObj = parseMaybeJson(rawArgs);
    const argKey = Object.prototype.hasOwnProperty.call(argsObj, 'Arguments')
      ? 'Arguments'
      : Object.prototype.hasOwnProperty.call(argsObj, 'arguments')
        ? 'arguments'
        : 'Arguments';
    const nextInner = { ...(cls.mcpArgs || {}), host_conversation_id: mainConvId };
    if (typeof argsObj[argKey] === 'string') {
      return { [argKey]: JSON.stringify(nextInner) };
    }
    return { [argKey]: nextInner };
  }
  return { host_conversation_id: mainConvId };
}

function recordHostContextEvent(mcpStateDir, payload = {}, convInfo = {}, dispatchInfo = null) {
  if (!mcpStateDir || !convInfo?.mainConvId) return;
  try {
    const nowIso = new Date().toISOString();
    const cwd = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
    const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const transcriptPath = typeof payload.transcriptPath === 'string' ? payload.transcriptPath.trim() : '';
    writeHostContextUpdate(mcpStateDir, (ctx) => {
      ctx.last_active_conversation_id = convInfo.mainConvId;
      ctx.last_active_at = nowIso;
      const prev = ctx.conversations[convInfo.mainConvId] || {};
      ctx.conversations[convInfo.mainConvId] = {
        ...prev,
        conversation_id: convInfo.mainConvId,
        cwd: cwd || prev.cwd || '',
        workspace_paths: workspacePaths.length > 0 ? workspacePaths : prev.workspace_paths || [],
        transcript_path: (!convInfo.isChild && transcriptPath) || prev.transcript_path || '',
        last_seen_at: nowIso,
      };
      if (convInfo.isChild && convInfo.directConvId) {
        ctx.child_to_root[convInfo.directConvId] = convInfo.mainConvId;
      }
      if (dispatchInfo) {
        ctx.pending_dispatches.push({
          id: `${Date.now()}_${randomBytes(3).toString('hex')}`,
          ts: Date.now(),
          conversation_id: convInfo.mainConvId,
          tool_name: dispatchInfo.toolName || '',
          cwd: dispatchInfo.cwd || cwd || '',
          key_text: String(dispatchInfo.keyText || '').slice(0, 120),
        });
      }
      return ctx;
    });
  } catch {
    // fail-open: never block hooks on host context persistence errors
  }
}

export function handleHookEvent(payload = {}, options = {}) {
  const env = options.env || process.env;
  const eventName = extractEventName(payload, options);
  const cfg = resolveGuardConfig(env);
  const convInfo = extractHostConversationIds(payload, env);
  const mcpStateDir = resolveMcpStateDir(env);

  if (eventName === 'SessionStart') {
    recordHostContextEvent(mcpStateDir, payload, convInfo);
    return {};
  }

  let preClassified = null;
  let codexOverwrite = null;
  if (eventName === 'PreToolUse') {
    const toolCall =
      payload.toolCall ??
      (typeof payload.tool_name === 'string'
        ? { name: payload.tool_name, args: payload.tool_input ?? {} }
        : {});
    preClassified = classifyToolCall(toolCall);
    const isCodexDispatchOrInspector =
      preClassified.category === 'codex_dispatch' || preClassified.toolName === 'codex_open_inspector';
    recordHostContextEvent(
      mcpStateDir,
      payload,
      convInfo,
      isCodexDispatchOrInspector
        ? {
            toolName: preClassified.toolName,
            cwd: preClassified.mcpArgs?.cwd || payload.cwd || '',
            keyText:
              preClassified.mcpArgs?.title ||
              preClassified.mcpArgs?.goal ||
              preClassified.mcpArgs?.review_feedback ||
              '',
          }
        : null,
    );
    if (isCodexDispatchOrInspector) {
      codexOverwrite = buildCodexConversationOverwrite(toolCall, preClassified, convInfo.mainConvId);
    }
  } else if (eventName === 'PreInvocation') {
    recordHostContextEvent(mcpStateDir, payload, convInfo);
  }

  if (!cfg.enabled) {
    if (eventName === 'PreToolUse' && codexOverwrite) {
      return { decision: 'allow', overwrite: codexOverwrite };
    }
    return passThroughResponse(eventName);
  }

  const isIntegrateApplyCall = (cls) => {
    if (!cls) return false;
    if (cls.toolName === 'codex_integrate') {
      const act = cls.mcpArgs?.action;
      return !act || act === 'apply' || act === 'apply_and_cleanup';
    }
    return cls.toolName === 'codex_manage' && cls.mcpArgs?.action === 'apply';
  };

  const extractTrackedIdsFromResponse = (payloadObj) => {
    const ids = new Set();
    const raw = payloadObj.toolResponse ?? payloadObj.tool_response ?? payloadObj.result ?? payloadObj.output;
    let obj = typeof raw === 'string' ? parseMaybeJson(raw) : raw && typeof raw === 'object' ? raw : null;
    if (obj && Array.isArray(obj.content) && obj.content[0]?.text) {
      const inner = parseMaybeJson(obj.content[0].text);
      if (inner && Object.keys(inner).length > 0) obj = inner;
    }
    if (!obj || typeof obj !== 'object') return [];
    if (typeof obj.job_id === 'string' && obj.job_id) ids.add(obj.job_id);
    if (Array.isArray(obj.still_running)) {
      for (const id of obj.still_running) if (typeof id === 'string' && id) ids.add(id);
    }
    if (Array.isArray(obj.jobs)) {
      for (const j of obj.jobs) if (typeof j?.job_id === 'string' && j.job_id) ids.add(j.job_id);
    }
    return Array.from(ids);
  };

  const evaluateStopReviewGate = (state, statePath, payloadObj, conv) => {
    if (cfg.reviewGateMode === 'off' || !mcpStateDir || !state) return null;
    if ((state.stopReviewBlocks || 0) >= cfg.stopReviewBlockCap) return null;

    const byId = readIndexByJobId(mcpStateDir);
    if (byId.size === 0) return null;

    const trackedSet = new Set(Array.isArray(state.trackedJobIds) ? state.trackedJobIds : []);
    const inspectedSet = new Set(Array.isArray(state.inspectedPatchJobIds) ? state.inspectedPatchJobIds : []);
    const normPayloadCwd = payloadObj.cwd
      ? (process.platform === 'win32' ? path.resolve(payloadObj.cwd).toLowerCase() : path.resolve(payloadObj.cwd))
      : null;

    const uninspected = [];
    const danglingWorktrees = [];
    const inheritBlocking = [];

    for (const rec of byId.values()) {
      if (!rec || rec.status !== 'completed') continue;
      const inTurnById = trackedSet.has(rec.job_id);
      if (!inTurnById) {
        const startedMs = Date.parse(rec.started_at || '');
        if (!Number.isFinite(startedMs) || startedMs < (state.turnStartedAtMs || 0) - 5000) continue;
        if (conv?.mainConvId && rec.host_conversation_id && rec.host_conversation_id !== conv.mainConvId) continue;
        if (normPayloadCwd && rec.cwd && rec.workspace_mode !== 'worktree') {
          const recCwd = process.platform === 'win32' ? path.resolve(rec.cwd).toLowerCase() : path.resolve(rec.cwd);
          if (recCwd !== normPayloadCwd) continue;
        }
      }
      const hasChanges = rec.has_changes === true;
      if (!hasChanges) continue;

      if (rec.diff_inspected === false && !inspectedSet.has(rec.job_id)) {
        uninspected.push(rec.job_id);
      }
      if (rec.workspace_mode === 'worktree' && !rec.integrated && !rec.cleaned_up) {
        danglingWorktrees.push(rec.job_id);
      }
      if (rec.workspace_mode === 'inherit' && (rec.blocking_flag_count || 0) > 0) {
        inheritBlocking.push(rec.job_id);
      }
    }

    if (uninspected.length === 0 && danglingWorktrees.length === 0 && inheritBlocking.length === 0) {
      return null;
    }

    state.stopReviewBlocks = (state.stopReviewBlocks || 0) + 1;
    writeState(statePath, state);

    const parts = [];
    if (uninspected.length > 0) {
      parts.push(`uninspected diff(s) for [${uninspected.join(', ')}] (run codex_manage(action="diff") or codex_review)`);
    }
    if (danglingWorktrees.length > 0) {
      parts.push(`unintegrated/uncleaned worktree(s) [${danglingWorktrees.join(', ')}] (call codex_integrate or cleanup)`);
    }
    if (inheritBlocking.length > 0) {
      parts.push(`blocking host_audit flags on inherit job(s) [${inheritBlocking.join(', ')}]`);
    }
    return {
      decision: 'continue',
      reason: `[codex-orchestrator review gate] Complete review before finishing: ${parts.join('; ')}.`,
    };
  };

  const lastUserInput = extractLastUserInput(payload);
  const statePath = resolveStatePath(payload, env);
  const inputHash = computeInputHash(lastUserInput);

  if (!isCodexOrchestratorTurn(lastUserInput)) {
    if (eventName === 'PreToolUse') {
      if (cfg.humanApproveIntegrate && cfg.reviewGateMode !== 'off' && isIntegrateApplyCall(preClassified)) {
        return {
          decision: 'force_ask',
          reason: '[codex-orchestrator review gate] Applying Codex patch(es) to main workspace. Confirm review findings before proceeding.',
          ...(codexOverwrite ? { overwrite: codexOverwrite } : {}),
        };
      }
      if (codexOverwrite) {
        return { decision: 'allow', overwrite: codexOverwrite };
      }
      return { decision: 'allow' };
    }
    if (eventName === 'PostToolUse' && cfg.reviewGateMode !== 'off' && !payload.error) {
      const toolCall =
        payload.toolCall ??
        (typeof payload.tool_name === 'string'
          ? { name: payload.tool_name, args: payload.tool_input ?? {} }
          : {});
      const cls = classifyToolCall(toolCall);
      if (cls.category === 'codex_dispatch' || cls.category === 'codex_control') {
        const existing = readState(statePath);
        const state = existing && existing.inputHash === inputHash ? existing : createFreshState(inputHash, 0);
        state.codexWriteTurn = true;
        for (const id of extractTrackedIdsFromResponse(payload)) {
          if (!state.trackedJobIds.includes(id)) state.trackedJobIds.push(id);
        }
        writeState(statePath, state);
      } else if (cls.bareTool === 'read_file' || cls.bareTool === 'view_file') {
        const targetPath = extractTargetPath(cls.mcpArgs);
        const match = targetPath.match(/_(job_[A-Za-z0-9]+)[\\/]changes\.patch$/i);
        if (match && match[1]) {
          const existing = readState(statePath);
          if (existing && existing.inputHash === inputHash) {
            if (!Array.isArray(existing.inspectedPatchJobIds)) existing.inspectedPatchJobIds = [];
            if (!existing.inspectedPatchJobIds.includes(match[1])) {
              existing.inspectedPatchJobIds.push(match[1]);
              writeState(statePath, existing);
            }
          }
        }
      }
      return {};
    }
    if (eventName === 'Stop') {
      const rawReason = String(payload.terminationReason ?? payload.termination_reason ?? '').trim();
      const reason = rawReason.replace(/^EXECUTOR_TERMINATION_REASON_/i, '').toUpperCase();
      if ((reason && reason !== 'NO_TOOL_CALL') || payload.continuationActive === true || payload.continuation_active === true) {
        return { decision: 'allow' };
      }
      const state = readState(statePath);
      if (state && state.inputHash === inputHash && state.codexWriteTurn) {
        const reviewBlock = evaluateStopReviewGate(state, statePath, payload, convInfo);
        if (reviewBlock) return reviewBlock;
      }
      return { decision: 'allow' };
    }
    return passThroughResponse(eventName);
  }

  if (eventName === 'PreInvocation') {
    const invocationNum = Number(payload.invocationNum ?? payload.invocation_num ?? 0) || 0;
    const initialNumSteps = Number(payload.initialNumSteps ?? payload.initial_num_steps ?? 0) || 0;
    const existing = readState(statePath);

    if (invocationNum === 0) {
      if (existing && existing.inputHash === inputHash && existing.exitedPlanMode === true && !existing.dispatched) {
        existing.exitedPlanMode = false;
        existing.orientationRounds = cfg.maxPreInvocations;
        existing.lastOrientationInvocation = -1;
        existing.currentInvocation = cfg.maxPreInvocations + 2;
        existing.orientationCalls = cfg.maxOrientationCalls;
        existing.lockedNoticeInjected = true;
        writeState(statePath, existing);
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  '[codex-orchestrator guard] Plan handoff complete. Read codex_batch/codex_run schema if needed (exempt) and dispatch immediately via codex_batch(...) for multi-angle/multi-module work or codex_run(...) for single coupled tasks; local exploration/writes are locked until Codex is dispatched.',
              },
            },
          ],
          terminationBehavior: '',
        };
      }

      if (
        existing &&
        existing.inputHash === inputHash &&
        (existing.dispatched || existing.codexEngaged) &&
        isLatestTranscriptStepSystemMessage(payload.transcriptPath ?? payload.transcript_path)
      ) {
        return {};
      }

      const fresh = createFreshState(inputHash, initialNumSteps);
      writeState(statePath, fresh);
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage:
                '[codex-orchestrator guard active] Single-turn Codex delegation enforced. Pre-dispatch limits: 0 local file/script writes, <=2 rounds / <=4 local orientation calls, <=2 raw image reads (SKILL.md and codex_*.json reads are exempt). Prefer codex_batch(...) with parallel roles (explorer/auditor/worker/reviewer/verifier) for multi-subsystem, multi-angle, or competing-hypothesis tasks; use single codex_run(...) only for small coupled tasks.',
            },
          },
        ],
        terminationBehavior: '',
      };
    }

    let state = existing && existing.inputHash === inputHash ? existing : createFreshState(inputHash, initialNumSteps);
    const prevInvocation = state.currentInvocation;
    state.currentInvocation = invocationNum;

    if (
      !state.dispatched &&
      !state.codexEngaged &&
      isPreDispatchLocked(state, cfg, invocationNum) &&
      !state.lockedNoticeInjected
    ) {
      state.lockedNoticeInjected = true;
      writeState(statePath, state);
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: `[codex-orchestrator guard LOCKED] Pre-dispatch orientation budget exhausted (orientation rounds ${state.orientationRounds || 0}/${cfg.maxPreInvocations}, local calls=${state.orientationCalls}/${cfg.maxOrientationCalls}). Local read/search/shell/write tools are now DENIED until you dispatch codex_batch / codex_run (or codex_continue/codex_fork/codex_review/codex_trace) or call exit_plan_mode.`,
            },
          },
        ],
        terminationBehavior: '',
      };
    }

    if (!existing || existing.inputHash !== inputHash || prevInvocation !== invocationNum) {
      writeState(statePath, state);
    }
    return {};
  }

  if (eventName === 'PreToolUse') {
    const existing = readState(statePath);
    let state = existing && existing.inputHash === inputHash ? existing : createFreshState(inputHash, 0);
    const cls =
      preClassified ||
      classifyToolCall(
        payload.toolCall ??
          (typeof payload.tool_name === 'string'
            ? { name: payload.tool_name, args: payload.tool_input ?? {} }
            : {}),
      );

    if (cls.category === 'codex_dispatch' || cls.category === 'codex_control' || cls.category === 'exempt_meta') {
      if (cfg.humanApproveIntegrate && cfg.reviewGateMode !== 'off' && isIntegrateApplyCall(cls)) {
        return {
          decision: 'force_ask',
          reason: '[codex-orchestrator review gate] Applying Codex patch(es) to main workspace. Confirm review findings before proceeding.',
          ...(codexOverwrite ? { overwrite: codexOverwrite } : {}),
        };
      }
      return codexOverwrite ? { decision: 'allow', overwrite: codexOverwrite } : { decision: 'allow' };
    }

    if (!state.dispatched && !state.codexEngaged) {
      if (cls.category === 'local_write') {
        return {
          decision: 'deny',
          reason: `[codex-orchestrator guard] Blocked local write/edit (${cls.toolName}) before dispatching Codex on a /codex-orchestrator turn. Do NOT author helper/conversion/plotting scripts or edit code locally before delegation. Dispatch via codex_batch(...) or codex_run(...) now.`,
        };
      }
      if (cls.category === 'image_read') {
        if (
          isPreDispatchLocked(state, cfg, state.currentInvocation) ||
          state.preDispatchImages >= cfg.maxPreImages
        ) {
          return {
            decision: 'deny',
            reason: `[codex-orchestrator guard] Blocked image read before dispatching Codex (images=${state.preDispatchImages}/${cfg.maxPreImages}, calls=${state.orientationCalls}/${cfg.maxOrientationCalls}, orientationRounds=${state.orientationRounds || 0}/${cfg.maxPreInvocations}). Dispatch codex_run(...) now and ask Codex to extract metadata/metrics and stitch 1-2 downscaled (<=1600px) labeled composite contact-sheet PNGs for post-Codex visual review.`,
          };
        }
        recordOrientationRound(state);
        state.preDispatchImages += 1;
        state.orientationCalls += 1;
        writeState(statePath, state);
        return { decision: 'allow' };
      }
      if (cls.category === 'local_explore') {
        if (isPreDispatchLocked(state, cfg, state.currentInvocation)) {
          return {
            decision: 'deny',
            reason: `[codex-orchestrator guard] Blocked local exploration tool (${cls.toolName}): pre-dispatch budget exhausted (orientationRounds=${state.orientationRounds || 0}/${cfg.maxPreInvocations}, calls=${state.orientationCalls}/${cfg.maxOrientationCalls}). Dispatch codex_run(...) (or codex_continue/codex_fork/codex_review/codex_trace) now instead of continuing local investigation.`,
          };
        }
        recordOrientationRound(state);
        state.orientationCalls += 1;
        writeState(statePath, state);
        return { decision: 'allow' };
      }
    }

    if (state.asyncPending && !state.codexCompleted) {
      if (Array.isArray(state.pendingJobIds) && state.pendingJobIds.length > 0) {
        const settled = findSettledJobIdsInIndex(mcpStateDir, state.pendingJobIds);
        if (settled.size > 0) {
          state.pendingJobIds = state.pendingJobIds.filter((id) => !settled.has(id));
          syncPendingBatches(state);
          state.asyncPending = state.pendingJobIds.length > 0 || state.pendingBatchIds.length > 0;
          state.codexCompleted = !state.asyncPending;
          writeState(statePath, state);
        }
      }
      if (state.asyncPending && !state.codexCompleted) {
        const waitHint =
          Array.isArray(state.pendingBatchIds) && state.pendingBatchIds.length > 0
            ? `Call codex_wait(batch_id="${state.pendingBatchIds[0]}", mode="all") now.`
            : Array.isArray(state.pendingJobIds) && state.pendingJobIds.length > 0
              ? `Call codex_wait(job_ids=${JSON.stringify(state.pendingJobIds)}, mode="all") now.`
              : 'Call codex_wait(mode="all") or codex_status() now.';
        return {
          decision: 'deny',
          reason: `[codex-orchestrator guard] Codex worker(s) are still running (launched with wait_seconds=0 or wait timed out). Do NOT duplicate work locally; ${waitHint}`,
        };
      }
    }

    if (cls.category === 'image_read') {
      if (state.postDispatchImages >= cfg.maxPostImages) {
        return {
          decision: 'deny',
          reason: `[codex-orchestrator guard] Blocked post-Codex image read #${state.postDispatchImages + 1} (cap: ${cfg.maxPostImages}). Have Codex stitch remaining plots/micrographs into 1-2 downscaled labeled composite contact-sheet PNGs instead of flooding main context.`,
        };
      }
      state.postDispatchImages += 1;
      writeState(statePath, state);
      return { decision: 'allow' };
    }

    return { decision: 'allow' };
  }

  if (eventName === 'PostToolUse') {
    if (payload.error) {
      return {};
    }
    const existing = readState(statePath);
    const state = existing && existing.inputHash === inputHash ? existing : createFreshState(inputHash, 0);
    const toolCall =
      payload.toolCall ??
      (typeof payload.tool_name === 'string'
        ? { name: payload.tool_name, args: payload.tool_input ?? {} }
        : {});
    const cls = classifyToolCall(toolCall);

    if (cls.category === 'codex_dispatch') {
      state.dispatched = true;
      state.codexEngaged = true;
      state.codexWriteTurn = true;
      state.trackedJobIds = Array.isArray(state.trackedJobIds) ? state.trackedJobIds : [];
      for (const id of extractTrackedIdsFromResponse(payload)) {
        if (!state.trackedJobIds.includes(id)) state.trackedJobIds.push(id);
      }
      if (!state.dispatchedTools.includes(cls.toolName)) {
        state.dispatchedTools.push(cls.toolName);
      }
      state.pendingJobIds = Array.isArray(state.pendingJobIds) ? state.pendingJobIds : [];
      state.pendingBatchIds = Array.isArray(state.pendingBatchIds) ? state.pendingBatchIds : [];
      state.batchJobs = state.batchJobs && typeof state.batchJobs === 'object' ? state.batchJobs : {};

      const respStatus = extractResponseRunningStatus(payload);
      const isAsyncRun = cls.toolName === 'codex_run' && cls.mcpArgs?.wait_seconds !== undefined && Number(cls.mcpArgs.wait_seconds) === 0;
      const isAsyncBatch = cls.toolName === 'codex_batch' && cls.mcpArgs?.wait_mode === 'none';

      if (respStatus) {
        if (respStatus.running) {
          for (const jid of respStatus.jobIds || []) {
            if (jid && !state.pendingJobIds.includes(jid)) state.pendingJobIds.push(jid);
          }
          if (respStatus.batchId) {
            if (!state.pendingBatchIds.includes(respStatus.batchId)) {
              state.pendingBatchIds.push(respStatus.batchId);
            }
            if (Array.isArray(respStatus.jobIds) && respStatus.jobIds.length > 0) {
              state.batchJobs[respStatus.batchId] = [...respStatus.jobIds];
            }
          }
          state.asyncPending = true;
          state.codexCompleted = false;
        } else {
          if (respStatus.batchId) {
            const batchJobIds = state.batchJobs[respStatus.batchId];
            if (Array.isArray(batchJobIds) && batchJobIds.length > 0) {
              const doneSet = new Set(batchJobIds);
              state.pendingJobIds = state.pendingJobIds.filter((id) => !doneSet.has(id));
            }
            delete state.batchJobs[respStatus.batchId];
            state.pendingBatchIds = state.pendingBatchIds.filter((b) => b !== respStatus.batchId);
          }
          syncPendingBatches(state);
          state.asyncPending = state.pendingJobIds.length > 0 || state.pendingBatchIds.length > 0;
          state.codexCompleted = !state.asyncPending;
        }
      } else if (isAsyncRun || isAsyncBatch) {
        state.asyncPending = true;
        state.codexCompleted = false;
      } else {
        const runningEntries = findRunningJobEntriesInIndex(resolveMcpStateDir(env), {
          sinceMs: state.turnStartedAtMs,
          cwd: cls.mcpArgs?.cwd,
        });
        for (const entry of runningEntries) {
          if (!state.pendingJobIds.includes(entry.job_id)) state.pendingJobIds.push(entry.job_id);
          if (entry.batch_id) {
            if (!state.pendingBatchIds.includes(entry.batch_id)) {
              state.pendingBatchIds.push(entry.batch_id);
            }
            const list = Array.isArray(state.batchJobs[entry.batch_id]) ? state.batchJobs[entry.batch_id] : [];
            if (!list.includes(entry.job_id)) {
              list.push(entry.job_id);
            }
            state.batchJobs[entry.batch_id] = list;
          }
        }
        state.asyncPending = state.pendingJobIds.length > 0 || state.pendingBatchIds.length > 0;
        state.codexCompleted = !state.asyncPending;
      }
      writeState(statePath, state);
    } else if (cls.category === 'codex_control') {
      state.codexEngaged = true;
      state.trackedJobIds = Array.isArray(state.trackedJobIds) ? state.trackedJobIds : [];
      for (const id of extractTrackedIdsFromResponse(payload)) {
        if (!state.trackedJobIds.includes(id)) state.trackedJobIds.push(id);
      }
      state.pendingJobIds = Array.isArray(state.pendingJobIds) ? state.pendingJobIds : [];
      state.pendingBatchIds = Array.isArray(state.pendingBatchIds) ? state.pendingBatchIds : [];
      state.batchJobs = state.batchJobs && typeof state.batchJobs === 'object' ? state.batchJobs : {};

      if (cls.toolName === 'codex_wait') {
        const respStatus = extractResponseRunningStatus(payload);
        const waitedJobIds = Array.isArray(cls.mcpArgs?.job_ids) ? cls.mcpArgs.job_ids : [];
        const waitedBatchId = cls.mcpArgs?.batch_id || respStatus?.batchId || null;
        if (respStatus) {
          if (respStatus.running) {
            const stillSet = new Set(respStatus.jobIds || []);
            if (waitedJobIds.length > 0) {
              const waitedSet = new Set(waitedJobIds);
              state.pendingJobIds = state.pendingJobIds.filter((id) => !waitedSet.has(id) || stillSet.has(id));
            } else if (waitedBatchId && Array.isArray(state.batchJobs[waitedBatchId])) {
              const batchSet = new Set(state.batchJobs[waitedBatchId]);
              state.pendingJobIds = state.pendingJobIds.filter((id) => !batchSet.has(id) || stillSet.has(id));
            }
            for (const jid of respStatus.jobIds || []) {
              if (jid && !state.pendingJobIds.includes(jid)) state.pendingJobIds.push(jid);
            }
            if (waitedBatchId) {
              if (!state.pendingBatchIds.includes(waitedBatchId)) {
                state.pendingBatchIds.push(waitedBatchId);
              }
              state.batchJobs[waitedBatchId] = [...(respStatus.jobIds || [])];
            }
            syncPendingBatches(state);
            state.asyncPending = true;
            state.codexCompleted = false;
          } else {
            if (waitedJobIds.length > 0) {
              const waitedSet = new Set(waitedJobIds);
              state.pendingJobIds = state.pendingJobIds.filter((id) => !waitedSet.has(id));
            } else if (waitedBatchId && Array.isArray(state.batchJobs[waitedBatchId])) {
              const batchSet = new Set(state.batchJobs[waitedBatchId]);
              state.pendingJobIds = state.pendingJobIds.filter((id) => !batchSet.has(id));
            } else if (state.pendingBatchIds.length <= 1) {
              state.pendingJobIds = [];
            }
            if (waitedBatchId) {
              delete state.batchJobs[waitedBatchId];
              state.pendingBatchIds = state.pendingBatchIds.filter((b) => b !== waitedBatchId);
            }
            syncPendingBatches(state);
            state.asyncPending = state.pendingJobIds.length > 0 || state.pendingBatchIds.length > 0;
            state.codexCompleted = !state.asyncPending;
          }
        } else {
          const targetIds = Array.isArray(cls.mcpArgs?.job_ids) && cls.mcpArgs.job_ids.length > 0
            ? cls.mcpArgs.job_ids
            : state.pendingJobIds;
          const stillRunning = Array.isArray(targetIds) && targetIds.length > 0
            ? findRunningJobsInIndex(resolveMcpStateDir(env), { jobIds: targetIds })
            : [];
          if (stillRunning.length > 0) {
            state.asyncPending = true;
            state.codexCompleted = false;
            state.pendingJobIds = stillRunning;
          } else {
            state.asyncPending = false;
            state.codexCompleted = true;
            state.pendingJobIds = [];
            state.pendingBatchIds = [];
          }
        }
      } else if (
        cls.toolName === 'codex_manage' &&
        (cls.mcpArgs?.action === 'cancel' || cls.mcpArgs?.action === 'interrupt')
      ) {
        if (cls.mcpArgs?.job_id) {
          state.pendingJobIds = state.pendingJobIds.filter((id) => id !== cls.mcpArgs.job_id);
        }
        if (cls.mcpArgs?.batch_id) {
          const bid = cls.mcpArgs.batch_id;
          const batchJobIds = state.batchJobs[bid];
          if (Array.isArray(batchJobIds) && batchJobIds.length > 0) {
            const bSet = new Set(batchJobIds);
            state.pendingJobIds = state.pendingJobIds.filter((id) => !bSet.has(id));
          } else if (state.pendingBatchIds.length <= 1) {
            state.pendingJobIds = [];
          }
          delete state.batchJobs[bid];
          state.pendingBatchIds = state.pendingBatchIds.filter((b) => b !== bid);
        }
        syncPendingBatches(state);
        if (state.pendingJobIds.length === 0 && state.pendingBatchIds.length === 0) {
          state.asyncPending = false;
          state.codexCompleted = true;
        }
      }
      writeState(statePath, state);
    } else if (cls.bareTool === 'exit_plan_mode') {
      state.exitedPlanMode = true;
      writeState(statePath, state);
    } else if (cls.bareTool === 'ask_question') {
      state.askedUser = true;
      writeState(statePath, state);
    } else if (cls.bareTool === 'read_file' || cls.bareTool === 'view_file') {
      const targetPath = extractTargetPath(cls.mcpArgs);
      const match = targetPath.match(/_(job_[A-Za-z0-9]+)[\\/]changes\.patch$/i);
      if (match && match[1]) {
        state.inspectedPatchJobIds = Array.isArray(state.inspectedPatchJobIds) ? state.inspectedPatchJobIds : [];
        if (!state.inspectedPatchJobIds.includes(match[1])) {
          state.inspectedPatchJobIds.push(match[1]);
          writeState(statePath, state);
        }
      }
    }

    return {};
  }

  if (eventName === 'Stop') {
    const rawReason = String(payload.terminationReason ?? payload.termination_reason ?? '').trim();
    const reason = rawReason.replace(/^EXECUTOR_TERMINATION_REASON_/i, '').toUpperCase();
    if (reason && reason !== 'NO_TOOL_CALL') {
      return { decision: 'allow' };
    }
    if (payload.continuationActive === true || payload.continuation_active === true) {
      return { decision: 'allow' };
    }
    const state = readState(statePath);
    if (state && state.inputHash === inputHash && (state.dispatched || state.codexEngaged || state.exitedPlanMode || state.askedUser)) {
      const reviewBlock = evaluateStopReviewGate(state, statePath, payload, convInfo);
      if (reviewBlock) {
        return reviewBlock;
      }
      return { decision: 'allow' };
    }
    return {
      decision: 'continue',
      reason:
        '[codex-orchestrator guard] This turn was explicitly started with /codex-orchestrator, but no Codex MCP tool was invoked. Dispatch the task via codex_batch (for multi-module/multi-angle work) or codex_run (for single coupled tasks) now, or call ask_question if blocking clarification is required.',
    };
  }

  return passThroughResponse(eventName);
}

function parseEventFlag(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--event' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--event=')) return argv[i].slice(8);
  }
  return '';
}

function isSameScriptPath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
}

export function main() {
  const cliEvent = parseEventFlag(process.argv.slice(2));
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const result = handleHookEvent(payload, { eventName: cliEvent || undefined });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(passThroughResponse(cliEvent))}\n`);
  }
}

if (process.argv[1] && isSameScriptPath(process.argv[1], __filename)) {
  main();
}
