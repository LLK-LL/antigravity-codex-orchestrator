import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { CodexBackend } from './base.mjs';
import { prepareCodexSpawn } from '../config.mjs';
import {
  classifyErrorCategory,
  classifyTerminalError,
  extractErrorMessage,
  truncateText,
} from '../event-normalizer.mjs';
import { buildScopedReviewPrompt, killProcessTree, parseHandbackFallback } from './exec-backend.mjs';

function hasConfigKey(extraConfig, key) {
  if (!Array.isArray(extraConfig)) return false;
  const prefix = `${key}=`;
  return extraConfig.some((entry) => typeof entry === 'string' && entry.trim().startsWith(prefix));
}

const DELTA_KIND_MAP = {
  'item/agentMessage/delta': 'agent_message',
  'item/reasoning/summaryTextDelta': 'reasoning_summary',
  'item/reasoning/textDelta': 'reasoning_raw',
  'item/commandExecution/outputDelta': 'command_output',
  'item/fileChange/outputDelta': 'file_change_output',
};

export class AppServerBackend extends CodexBackend {
  constructor(config = {}) {
    super();
    this.config = config;
  }

  _runAppServerSession({
    action,
    cwd,
    threadId: initialThreadId = null,
    promptText,
    schemaPath = null,
    lastMessagePath,
    sandbox = 'workspace-write',
    approveForMe = true,
    model = null,
    provider = null,
    profile = null,
    leanMode,
    stateDir,
    reasoningEffort = null,
    reasoningSummary = null,
    showRawReasoning = false,
    internalMultiAgent = 'off',
    skipLeanSync = false,
    extraConfig = null,
    reviewSpec = null,
    callbacks,
  }) {
    const prepared = prepareCodexSpawn({
      explicitBin: this.config.codexBin,
      leanMode: leanMode ?? this.config.defaultLeanMode ?? true,
      stateDir: stateDir ?? this.config.stateDir,
      skipLeanSync,
    });

    const args = [...prepared.prefixArgs];
    if (profile) {
      args.push('-p', profile);
    }
    if (reasoningSummary && reasoningSummary !== 'off' && !hasConfigKey(extraConfig, 'model_reasoning_summary')) {
      args.push('-c', `model_reasoning_summary="${reasoningSummary}"`);
    }
    if (showRawReasoning && !hasConfigKey(extraConfig, 'show_raw_agent_reasoning')) {
      args.push('-c', 'show_raw_agent_reasoning=true');
    }
    if (internalMultiAgent === 'on') {
      if (!hasConfigKey(extraConfig, 'features.multi_agent_v2')) {
        args.push('-c', 'features.multi_agent_v2=true');
      }
      if (!hasConfigKey(extraConfig, 'agents.max_threads')) {
        args.push('-c', 'agents.max_threads=3');
      }
      if (!hasConfigKey(extraConfig, 'agents.max_depth')) {
        args.push('-c', 'agents.max_depth=1');
      }
    } else {
      if (!hasConfigKey(extraConfig, 'features.multi_agent')) {
        args.push('-c', 'features.multi_agent=false');
      }
      if (!hasConfigKey(extraConfig, 'features.multi_agent_v2')) {
        args.push('-c', 'features.multi_agent_v2=false');
      }
    }
    if (Array.isArray(extraConfig)) {
      for (const kv of extraConfig) {
        args.push('-c', kv);
      }
    }
    args.push('app-server', '--stdio');

    const child = spawn(prepared.command, args, {
      cwd,
      env: prepared.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let nextRpcId = 1;
    const pendingRpc = new Map();
    let stdoutBuffer = '';
    let activeThreadId = initialThreadId;
    let threadStartedEmitted = false;
    let activeTurnId = null;
    let lastAgentText = '';
    let deltaAgentText = '';
    let latestUsage = null;
    let lastErrorMessage = null;
    let fastFailed = false;
    let fastFailInfo = null;
    let cancelled = false;
    let turnDoneResolve;
    let turnDoneReject;
    const fastFailEnabled = this.config.fastFailNonRetryable !== false;

    const turnDonePromise = new Promise((resolve, reject) => {
      turnDoneResolve = resolve;
      turnDoneReject = reject;
    });

    const sendRpc = (method, params = {}) => {
      const id = nextRpcId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject, method });
        try {
          child.stdin.write(JSON.stringify({ id, method, params }) + '\n', 'utf8');
        } catch (err) {
          pendingRpc.delete(id);
          reject(err);
        }
      });
    };

    const sendNotification = (method, params = {}) => {
      try {
        child.stdin.write(JSON.stringify({ method, params }) + '\n', 'utf8');
      } catch {
        // ignore if closed
      }
    };

    const sendResponse = (id, result) => {
      try {
        child.stdin.write(JSON.stringify({ id, result }) + '\n', 'utf8');
      } catch {
        // ignore if closed
      }
    };

    const maybeTriggerFastFail = (errMsg) => {
      if (!fastFailEnabled || fastFailed || cancelled || !errMsg) return;
      const term = classifyTerminalError(errMsg);
      if (!term?.fastFail) return;
      fastFailed = true;
      fastFailInfo = { ...term, message: errMsg };
      const ffNotification = {
        method: 'error',
        params: {
          error: {
            message: `[codex-orchestrator fast-fail: ${term.category}] Aborted non-retryable upstream error immediately: ${truncateText(errMsg, 600)}`,
          },
          error_category: term.category,
          fast_fail: true,
        },
      };
      callbacks?.onEvent?.(JSON.stringify(ffNotification), ffNotification);
      if (activeThreadId && activeTurnId) {
        void sendRpc('turn/interrupt', {
          threadId: activeThreadId,
          turnId: activeTurnId,
        }).catch(() => {});
      }
      killProcessTree(child);
      turnDoneResolve({
        turnStatus: 'failed',
        turnErr: errMsg,
        fastFailed: true,
        errorCategory: term.category,
      });
    };

    const handleServerRequest = (msg) => {
      const { id, method } = msg;
      const allowEdits = sandbox !== 'read-only' && approveForMe;
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        sendResponse(id, { decision: allowEdits ? 'accept' : 'decline' });
        return;
      }
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        sendResponse(id, { decision: allowEdits ? 'approved' : 'denied' });
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        sendResponse(id, { permissions: {}, scope: 'turn' });
        return;
      }
      if (method === 'item/tool/requestUserInput') {
        sendResponse(id, { answers: {} });
        return;
      }
      sendResponse(id, {});
    };

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        callbacks?.onEvent?.(trimmed, { type: 'raw_stdout', text: trimmed });
        return;
      }

      // Response to our RPC request
      if (msg.id !== undefined && msg.method === undefined) {
        const entry = pendingRpc.get(msg.id);
        if (entry) {
          pendingRpc.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }

      // Incoming server request requiring reply
      if (msg.id !== undefined && typeof msg.method === 'string') {
        handleServerRequest(msg);
        return;
      }

      // Server notification
      if (typeof msg.method === 'string') {
        const method = msg.method;
        const params = msg.params || {};

        if (method === 'thread/started') {
          const tid = params.thread?.id || params.threadId || null;
          if (tid) activeThreadId = tid;
          threadStartedEmitted = true;
        } else if (method === 'turn/started') {
          const turnId = params.turn?.id || params.turnId || null;
          if (turnId) activeTurnId = turnId;
        } else if (Object.prototype.hasOwnProperty.call(DELTA_KIND_MAP, method)) {
          const delta = typeof params.delta === 'string' ? params.delta : '';
          if (method === 'item/agentMessage/delta' && delta) {
            deltaAgentText += delta;
          }
          if (delta) {
            const itemId = params.itemId || params.item_id || params.id || 'live_default';
            callbacks?.onDelta?.({
              kind: DELTA_KIND_MAP[method],
              itemId,
              delta,
              method,
              timestamp: new Date().toISOString(),
            });
          }
          // Skip forwarding high-frequency token deltas to keep timeline.jsonl clean
          return;
        } else if (method === 'item/completed') {
          const item = params.item || {};
          if ((item.type === 'agentMessage' || item.type === 'agent_message') && typeof item.text === 'string') {
            lastAgentText = item.text;
          }
        } else if (method === 'thread/tokenUsage/updated') {
          const tu = params.tokenUsage || {};
          const last = tu.last || tu.total || null;
          if (last) {
            latestUsage = {
              input_tokens: last.inputTokens ?? last.input_tokens ?? 0,
              cached_input_tokens: last.cachedInputTokens ?? last.cached_input_tokens ?? 0,
              output_tokens: last.outputTokens ?? last.output_tokens ?? 0,
              reasoning_output_tokens: last.reasoningOutputTokens ?? last.reasoning_output_tokens ?? 0,
              ...(tu.modelContextWindow ? { model_context_window: tu.modelContextWindow } : {}),
            };
          }
        }

        callbacks?.onEvent?.(trimmed, msg);

        const errMsg = extractErrorMessage(msg);
        if (errMsg) {
          lastErrorMessage = errMsg;
          maybeTriggerFastFail(errMsg);
        }

        if (method === 'turn/completed') {
          const turnStatus = params.turn?.status || 'completed';
          const turnErr = params.turn?.error?.message || null;
          if (turnErr) lastErrorMessage = turnErr;
          turnDoneResolve({
            turnStatus,
            turnErr,
          });
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let idx;
      while ((idx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, idx);
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      callbacks?.onStderr?.(chunk);
      if (!fastFailed && !cancelled && classifyTerminalError(chunk)) {
        const trimmedErr = String(chunk).trim();
        if (!lastErrorMessage && trimmedErr) {
          lastErrorMessage = trimmedErr;
        }
        maybeTriggerFastFail(trimmedErr);
      }
    });

    child.on('error', (err) => {
      for (const entry of pendingRpc.values()) {
        entry.reject(err);
      }
      pendingRpc.clear();
      turnDoneReject(err);
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      for (const entry of pendingRpc.values()) {
        entry.reject(new Error(`app-server exited with code ${code}`));
      }
      pendingRpc.clear();
      turnDoneResolve({
        turnStatus: cancelled ? 'interrupted' : code === 0 ? 'completed' : 'failed',
        turnErr: null,
        processExited: true,
        exitCode: code,
      });
    });

    const promise = (async () => {
      await sendRpc('initialize', {
        clientInfo: {
          name: 'codex-orchestrator',
          version: '0.2.0',
        },
        capabilities: {},
      });
      sendNotification('initialized', {});

      const threadParams = {
        cwd,
        approvalPolicy: 'never',
        sandbox,
        ...(model ? { model } : {}),
        ...(provider ? { modelProvider: provider } : {}),
      };

      let threadRes;
      if (action === 'continue') {
        threadRes = await sendRpc('thread/resume', {
          ...threadParams,
          threadId: initialThreadId,
        });
      } else if (action === 'fork') {
        threadRes = await sendRpc('thread/fork', {
          ...threadParams,
          threadId: initialThreadId,
        });
      } else {
        threadRes = await sendRpc('thread/start', threadParams);
      }

      const resolvedThreadId = threadRes?.thread?.id || threadRes?.threadId || activeThreadId;
      if (resolvedThreadId) {
        activeThreadId = resolvedThreadId;
        if (!threadStartedEmitted) {
          threadStartedEmitted = true;
          // Emit synthetic thread/started only if server didn't emit notification first
          callbacks?.onEvent?.(
            JSON.stringify({ method: 'thread/started', params: { thread: { id: resolvedThreadId } } }),
            { method: 'thread/started', params: { thread: { id: resolvedThreadId } } },
          );
        }
      }

      let outputSchemaObj = undefined;
      if (schemaPath && fs.existsSync(schemaPath)) {
        try {
          outputSchemaObj = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
        } catch {
          outputSchemaObj = undefined;
        }
      }

      if (action === 'review') {
        const scopedPrompt = buildScopedReviewPrompt({
          target: reviewSpec?.target,
          baseBranch: reviewSpec?.baseBranch,
          commitSha: reviewSpec?.commitSha,
          title: reviewSpec?.title,
          promptText,
        });
        const targetObj = scopedPrompt
          ? { type: 'custom', instructions: scopedPrompt }
          : reviewSpec?.target === 'base' && reviewSpec?.baseBranch
            ? { type: 'baseBranch', branch: reviewSpec.baseBranch }
            : reviewSpec?.target === 'commit' && reviewSpec?.commitSha
              ? { type: 'commit', sha: reviewSpec.commitSha, ...(reviewSpec?.title ? { title: reviewSpec.title } : {}) }
              : { type: 'uncommittedChanges' };
        const revRes = await sendRpc('review/start', {
          threadId: activeThreadId,
          target: targetObj,
        });
        if (revRes?.turn?.id) activeTurnId = revRes.turn.id;
      } else {
        const turnRes = await sendRpc('turn/start', {
          threadId: activeThreadId,
          input: [{ type: 'text', text: promptText }],
          cwd,
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          ...(outputSchemaObj ? { outputSchema: outputSchemaObj } : {}),
        });
        if (turnRes?.turn?.id) activeTurnId = turnRes.turn.id;
      }

      const done = await turnDonePromise;

      // Close app-server cleanly now that turn completed
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => killProcessTree(child), 250).unref();

      const finalAgentText = lastAgentText || deltaAgentText;
      if (lastMessagePath && finalAgentText) {
        try {
          fs.writeFileSync(lastMessagePath, finalAgentText, 'utf8');
        } catch {
          // ignore
        }
      }

      const effectiveCancelled = !fastFailed && (cancelled || done.turnStatus === 'interrupted');
      const effectiveError = fastFailInfo?.message || done.turnErr || lastErrorMessage || null;
      const exitCode = fastFailed
        ? 1
        : effectiveCancelled
          ? 130
          : done.turnStatus === 'failed' || done.turnErr
            ? 1
            : 0;
      const effectiveCategory =
        fastFailInfo?.category ||
        done.errorCategory ||
        (effectiveError && exitCode !== 0 ? classifyErrorCategory(effectiveError) : null);

      const handback = parseHandbackFallback(lastMessagePath, finalAgentText, exitCode, effectiveCancelled, {
        lastError: effectiveError,
        errorCategory: effectiveCategory,
        fastFailed,
      });

      return {
        exitCode,
        signal: null,
        cancelled: effectiveCancelled,
        fastFailed,
        errorCategory: effectiveCategory,
        lastError: effectiveError,
        handback,
        lastAgentText: finalAgentText,
        usage: latestUsage,
        leanInfo: prepared.leanInfo,
      };
    })();

    return {
      pid: child.pid,
      promise,
      leanInfo: prepared.leanInfo,
      supportsLiveControl: true,
      steer: async (message) => {
        if (!activeThreadId || !activeTurnId) {
          throw new Error('Cannot steer: threadId or turnId not yet initialized');
        }
        const ev = { method: 'orchestrator/steer', params: { threadId: activeThreadId, turnId: activeTurnId, message } };
        callbacks?.onEvent?.(JSON.stringify(ev), ev);
        return sendRpc('turn/steer', {
          threadId: activeThreadId,
          expectedTurnId: activeTurnId,
          input: [{ type: 'text', text: message }],
        });
      },
      interrupt: async () => {
        if (!fastFailed) cancelled = true;
        if (activeThreadId && activeTurnId) {
          try {
            return await sendRpc('turn/interrupt', {
              threadId: activeThreadId,
              turnId: activeTurnId,
            });
          } catch {
            // fallback to kill
          }
        }
        killProcessTree(child);
        return { interrupted: true };
      },
      compact: async () => {
        if (!activeThreadId) {
          throw new Error('Cannot compact: threadId not yet initialized');
        }
        return sendRpc('thread/compact/start', { threadId: activeThreadId });
      },
      cancel: () => {
        if (!fastFailed) cancelled = true;
        if (activeThreadId && activeTurnId) {
          void sendRpc('turn/interrupt', {
            threadId: activeThreadId,
            turnId: activeTurnId,
          }).catch(() => {});
        }
        setTimeout(() => killProcessTree(child), 200).unref();
      },
    };
  }

  startRun(spec, callbacks) {
    return this._runAppServerSession({ ...spec, action: 'run', callbacks });
  }

  startContinue(spec, callbacks) {
    return this._runAppServerSession({ ...spec, action: 'continue', callbacks });
  }

  startFork(spec, callbacks) {
    return this._runAppServerSession({ ...spec, action: 'fork', callbacks });
  }

  startReview(spec, callbacks) {
    return this._runAppServerSession({
      ...spec,
      action: 'review',
      reviewSpec: {
        target: spec.target,
        baseBranch: spec.baseBranch,
        commitSha: spec.commitSha,
        title: spec.title,
      },
      callbacks,
    });
  }
}
