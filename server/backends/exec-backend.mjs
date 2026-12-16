import fs from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { CodexBackend } from './base.mjs';
import { prepareCodexSpawn } from '../config.mjs';
import {
  classifyErrorCategory,
  classifyTerminalError,
  extractErrorMessage,
  truncateText,
} from '../event-normalizer.mjs';

export function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    });
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 3000);
  timer.unref();
}

export function parseHandbackFallback(lastMsgPath, lastAgentText, exitCode, cancelled, options = {}) {
  const { lastError = null, errorCategory = null, fastFailed = false } = options || {};
  const cleanedError = typeof lastError === 'string' && lastError.trim() ? lastError.trim() : null;
  const resolvedCategory = errorCategory || (cleanedError ? classifyErrorCategory(cleanedError) : null);

  let rawText = '';
  if (lastMsgPath && fs.existsSync(lastMsgPath)) {
    try {
      rawText = fs.readFileSync(lastMsgPath, 'utf8').trim();
    } catch {
      rawText = '';
    }
  }
  if (!rawText && lastAgentText) {
    rawText = lastAgentText.trim();
  }

  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && typeof parsed.status === 'string') {
        if (cleanedError) {
          if (parsed.status === 'completed' && (exitCode !== 0 || fastFailed)) {
            parsed.status = 'failed';
            parsed.error = truncateText(cleanedError, 1200);
            if (resolvedCategory) parsed.error_category = resolvedCategory;
            if (fastFailed) parsed.fast_failed = true;
            const tag = `[${fastFailed ? 'FAST-FAILED' : 'FAILED'}${resolvedCategory ? ` (${resolvedCategory})` : ''}]`;
            parsed.summary = `${tag} ${truncateText(cleanedError, 400)}\n\n${parsed.summary || ''}`.trim();
          } else if (parsed.status !== 'completed') {
            if (!parsed.error) parsed.error = truncateText(cleanedError, 1200);
            if (resolvedCategory && !parsed.error_category) parsed.error_category = resolvedCategory;
            if (fastFailed && !parsed.fast_failed) parsed.fast_failed = true;
          }
        }
        return parsed;
      }
    } catch {
      // Fall through to synthesized structured wrapper
    }
  }

  const status = cancelled && !fastFailed ? 'blocked' : exitCode === 0 && !fastFailed ? 'completed' : 'failed';
  let summary = '';
  if (status === 'completed') {
    summary = rawText || `Codex exited with code ${exitCode}.`;
  } else if (cleanedError) {
    const tag = fastFailed
      ? `[FAST-FAILED${resolvedCategory ? ` (${resolvedCategory})` : ''}]`
      : cancelled
        ? `[CANCELLED after error${resolvedCategory ? ` (${resolvedCategory})` : ''}]`
        : `[FAILED (exit=${exitCode}${resolvedCategory ? `, ${resolvedCategory}` : ''})]`;
    summary = rawText
      ? `${tag} ${truncateText(cleanedError, 500)}\n\nLast intermediate progress before failure: ${truncateText(rawText, 600)}`
      : `${tag} ${truncateText(cleanedError, 800)}`;
  } else if (cancelled) {
    summary = rawText
      ? `[CANCELLED] Execution cancelled by orchestrator.\n\nLast intermediate progress: ${truncateText(rawText, 600)}`
      : 'Execution cancelled by orchestrator.';
  } else {
    summary = rawText
      ? `[FAILED (exit=${exitCode})] Codex exited abnormally before producing a structured handback.\n\nLast intermediate progress: ${truncateText(rawText, 600)}`
      : `Codex exited with code ${exitCode}.`;
  }

  return {
    status,
    summary,
    ...(cleanedError ? { error: truncateText(cleanedError, 1200) } : {}),
    ...(resolvedCategory ? { error_category: resolvedCategory } : {}),
    ...(fastFailed ? { fast_failed: true } : {}),
    completed_steps: [],
    remaining_steps: [],
    files_changed: [],
    verification: [],
    replan_trigger_hit: null,
    questions_for_orchestrator: [],
    pitfalls_discovered: [],
  };
}

function hasConfigKey(extraConfig, key) {
  if (!Array.isArray(extraConfig)) return false;
  const prefix = `${key}=`;
  return extraConfig.some((entry) => typeof entry === 'string' && entry.trim().startsWith(prefix));
}

export function buildScopedReviewPrompt({ target = 'uncommitted', baseBranch = null, commitSha = null, title = null, promptText = '' } = {}) {
  const trimmed = typeof promptText === 'string' ? promptText.trim() : '';
  if (!trimmed) return null;
  if (target === 'base' && baseBranch) {
    return `Review code changes against base branch \`${baseBranch}\` (e.g. \`git diff ${baseBranch}...HEAD\`).\n\nCustom review instructions:\n${trimmed}`;
  }
  if (target === 'commit' && commitSha) {
    return `Review code changes introduced by commit \`${commitSha}\`${title ? ` (${title})` : ''} (e.g. \`git show ${commitSha}\`).\n\nCustom review instructions:\n${trimmed}`;
  }
  return `Review all uncommitted changes (staged, unstaged, and untracked files) in this repository.\n\nCustom review instructions:\n${trimmed}`;
}

export function appendGitSafeDirectoriesEnv(env = {}, dirs = [], platform = process.platform) {
  const nextEnv = { ...env };
  const rawDirs = Array.isArray(dirs) ? dirs : [];
  if (rawDirs.length === 0) return nextEnv;

  const parsedCount = Number.parseInt(String(nextEnv.GIT_CONFIG_COUNT ?? '0'), 10);
  let idx = Number.isFinite(parsedCount) && parsedCount > 0 ? parsedCount : 0;

  const seen = new Set();
  for (let i = 0; i < idx; i += 1) {
    if (String(nextEnv[`GIT_CONFIG_KEY_${i}`] || '').trim().toLowerCase() === 'safe.directory') {
      const existingVal = String(nextEnv[`GIT_CONFIG_VALUE_${i}`] || '').trim().replace(/\\/g, '/');
      if (existingVal) {
        seen.add(platform === 'win32' ? existingVal.toLowerCase() : existingVal);
      }
    }
  }

  for (const dir of rawDirs) {
    const posix = String(dir || '').trim().replace(/\\/g, '/');
    if (!posix) continue;
    const dedupeKey = platform === 'win32' ? posix.toLowerCase() : posix;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    nextEnv[`GIT_CONFIG_KEY_${idx}`] = 'safe.directory';
    nextEnv[`GIT_CONFIG_VALUE_${idx}`] = posix;
    idx += 1;
  }

  if (idx > 0) {
    nextEnv.GIT_CONFIG_COUNT = String(idx);
  }
  return nextEnv;
}

export class ExecBackend extends CodexBackend {
  constructor(config = {}) {
    super();
    this.config = config;
  }

  _spawnCodex({ args, cwd, promptText, lastMessagePath, leanMode, stateDir, skipLeanSync = false, safeDirectories = [], callbacks }) {
    const prepared = prepareCodexSpawn({
      explicitBin: this.config.codexBin,
      leanMode: leanMode ?? this.config.defaultLeanMode ?? true,
      stateDir: stateDir ?? this.config.stateDir,
      skipLeanSync,
    });
    const fullArgs = [...prepared.prefixArgs, ...args];
    const spawnEnv =
      process.platform === 'win32' && Array.isArray(safeDirectories) && safeDirectories.length > 0
        ? appendGitSafeDirectoriesEnv(prepared.env, safeDirectories)
        : prepared.env;

    const child = spawn(prepared.command, fullArgs, {
      cwd,
      env: spawnEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuffer = '';
    let lastAgentText = '';
    let lastErrorMessage = null;
    let fastFailed = false;
    let fastFailInfo = null;
    let cancelled = false;
    let settled = false;
    const fastFailEnabled = this.config.fastFailNonRetryable !== false;

    const maybeTriggerFastFail = (errMsg) => {
      if (!fastFailEnabled || fastFailed || cancelled || !errMsg) return;
      const term = classifyTerminalError(errMsg);
      if (!term?.fastFail) return;
      fastFailed = true;
      fastFailInfo = { ...term, message: errMsg };
      const ffEvent = {
        type: 'error',
        error_category: term.category,
        fast_fail: true,
        message: `[codex-orchestrator fast-fail: ${term.category}] Aborted non-retryable upstream error immediately: ${truncateText(errMsg, 600)}`,
      };
      callbacks?.onEvent?.(JSON.stringify(ffEvent), ffEvent);
      killProcessTree(child);
    };

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsedObj = null;
      try {
        parsedObj = JSON.parse(trimmed);
      } catch {
        parsedObj = { type: 'raw_stdout', text: trimmed };
      }

      if (
        parsedObj?.type === 'item.completed' &&
        (parsedObj?.item?.type === 'agent_message' || parsedObj?.item?.type === 'agentMessage') &&
        typeof parsedObj?.item?.text === 'string'
      ) {
        lastAgentText = parsedObj.item.text;
      }

      callbacks?.onEvent?.(trimmed, parsedObj);

      const errMsg = extractErrorMessage(parsedObj);
      if (errMsg) {
        lastErrorMessage = errMsg;
        maybeTriggerFastFail(errMsg);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let idx;
      while ((idx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, idx);
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        processLine(line);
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

    if (promptText !== null && promptText !== undefined) {
      child.stdin.write(promptText, 'utf8');
    }
    child.stdin.end();

    const promise = new Promise((resolve, reject) => {
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        if (stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
          stdoutBuffer = '';
        }

        const effectiveCancelled = !fastFailed && cancelled;
        const exitCode = fastFailed ? 1 : (code ?? (effectiveCancelled ? 130 : 1));
        const effectiveError = fastFailInfo?.message || lastErrorMessage || null;
        const effectiveCategory =
          fastFailInfo?.category || (effectiveError && exitCode !== 0 ? classifyErrorCategory(effectiveError) : null);
        const handback = parseHandbackFallback(lastMessagePath, lastAgentText, exitCode, effectiveCancelled, {
          lastError: effectiveError,
          errorCategory: effectiveCategory,
          fastFailed,
        });

        resolve({
          exitCode,
          signal,
          cancelled: effectiveCancelled,
          fastFailed,
          errorCategory: effectiveCategory,
          lastError: effectiveError,
          handback,
          lastAgentText,
          leanInfo: prepared.leanInfo,
        });
      });
    });

    return {
      pid: child.pid,
      promise,
      leanInfo: prepared.leanInfo,
      cancel: () => {
        if (!fastFailed) {
          cancelled = true;
        }
        killProcessTree(child);
      },
    };
  }

  _buildCommonConfigArgs({ model, provider, reasoningEffort, reasoningSummary, showRawReasoning, internalMultiAgent = 'off', extraConfig }) {
    const args = [];
    if (model) {
      args.push('-m', model);
    }
    if (provider) {
      args.push('-c', `model_provider="${provider}"`);
    }
    if (reasoningEffort) {
      args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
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
    return args;
  }

  _appendSandboxArgs(args, { sandbox, approveForMe, extraConfig, supportsSandboxFlag }) {
    if (supportsSandboxFlag) {
      if (approveForMe && sandbox === 'workspace-write') {
        args.push('--approve-for-me');
      } else {
        if (sandbox) {
          args.push('-s', sandbox);
        }
        if (!hasConfigKey(extraConfig, 'approval_policy')) {
          args.push('-c', 'approval_policy="never"');
        }
      }
      return;
    }

    if (sandbox === 'danger-full-access') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
      return;
    }
    if (sandbox && !hasConfigKey(extraConfig, 'sandbox_mode')) {
      args.push('-c', `sandbox_mode="${sandbox}"`);
    }
    if (!hasConfigKey(extraConfig, 'approval_policy')) {
      args.push('-c', 'approval_policy="never"');
    }
  }

  startRun(spec, callbacks) {
    const {
      cwd,
      promptText,
      schemaPath,
      lastMessagePath,
      sandbox = 'workspace-write',
      addDirs = [],
      approveForMe = true,
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      reasoningSummary,
      showRawReasoning,
      internalMultiAgent,
      skipLeanSync,
      safeDirectories = [],
      extraConfig,
    } = spec;

    const args = [
      ...(profile ? ['-p', profile] : []),
      '-C', cwd,
      'exec',
      '--json',
      '--output-schema', schemaPath,
      '-o', lastMessagePath,
    ];
    this._appendSandboxArgs(args, { sandbox, approveForMe, extraConfig, supportsSandboxFlag: true });
    if (Array.isArray(addDirs)) {
      for (const dir of addDirs) {
        if (typeof dir === 'string' && dir.trim()) {
          args.push('--add-dir', dir.trim());
        }
      }
    }
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    args.push(...this._buildCommonConfigArgs({ model, provider, reasoningEffort, reasoningSummary, showRawReasoning, internalMultiAgent, extraConfig }));
    args.push('-');

    return this._spawnCodex({
      args,
      cwd,
      promptText,
      lastMessagePath,
      leanMode,
      stateDir,
      skipLeanSync,
      safeDirectories,
      callbacks,
    });
  }

  startContinue(spec, callbacks) {
    const {
      cwd,
      threadId,
      promptText,
      schemaPath,
      lastMessagePath,
      sandbox,
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      reasoningSummary,
      showRawReasoning,
      internalMultiAgent,
      skipLeanSync,
      safeDirectories = [],
      extraConfig,
    } = spec;

    const args = [
      ...(profile ? ['-p', profile] : []),
      '-C', cwd,
      'exec', 'resume',
      '--json',
      '--output-schema', schemaPath,
      '-o', lastMessagePath,
    ];
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    this._appendSandboxArgs(args, { sandbox, approveForMe: false, extraConfig, supportsSandboxFlag: false });
    args.push(...this._buildCommonConfigArgs({ model, provider, reasoningEffort, reasoningSummary, showRawReasoning, internalMultiAgent, extraConfig }));
    args.push(threadId, '-');

    return this._spawnCodex({
      args,
      cwd,
      promptText,
      lastMessagePath,
      leanMode,
      stateDir,
      skipLeanSync,
      safeDirectories,
      callbacks,
    });
  }

  startFork(spec, callbacks) {
    const {
      cwd,
      threadId,
      promptText,
      schemaPath,
      lastMessagePath,
      sandbox,
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      reasoningSummary,
      showRawReasoning,
      internalMultiAgent,
      skipLeanSync,
      safeDirectories = [],
      extraConfig,
    } = spec;

    const args = [
      ...(profile ? ['-p', profile] : []),
      '-C', cwd,
      'exec', 'fork',
      '--json',
      '--output-schema', schemaPath,
      '-o', lastMessagePath,
    ];
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    this._appendSandboxArgs(args, { sandbox, approveForMe: false, extraConfig, supportsSandboxFlag: false });
    args.push(...this._buildCommonConfigArgs({ model, provider, reasoningEffort, reasoningSummary, showRawReasoning, internalMultiAgent, extraConfig }));
    args.push(threadId, '-');

    return this._spawnCodex({
      args,
      cwd,
      promptText,
      lastMessagePath,
      leanMode,
      stateDir,
      skipLeanSync,
      safeDirectories,
      callbacks,
    });
  }

  startReview(spec, callbacks) {
    const {
      cwd,
      target = 'uncommitted',
      baseBranch,
      commitSha,
      title,
      promptText,
      lastMessagePath,
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      reasoningSummary,
      showRawReasoning,
      internalMultiAgent,
      skipLeanSync,
      safeDirectories = [],
      extraConfig,
    } = spec;

    const scopedPrompt = buildScopedReviewPrompt({ target, baseBranch, commitSha, title, promptText });
    const args = [
      ...(profile ? ['-p', profile] : []),
      '-C', cwd,
      'exec', 'review',
      '--json',
      '-o', lastMessagePath,
    ];
    if (!scopedPrompt) {
      if (target === 'base' && baseBranch) {
        args.push('--base', baseBranch);
      } else if (target === 'commit' && commitSha) {
        args.push('--commit', commitSha);
      } else {
        args.push('--uncommitted');
      }
    }
    if (title) {
      args.push('--title', title);
    }
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    if (!hasConfigKey(extraConfig, 'approval_policy')) {
      args.push('-c', 'approval_policy="never"');
    }
    args.push(...this._buildCommonConfigArgs({ model, provider, reasoningEffort, reasoningSummary, showRawReasoning, internalMultiAgent, extraConfig }));
    if (scopedPrompt) {
      args.push('-');
    }

    return this._spawnCodex({
      args,
      cwd,
      promptText: scopedPrompt,
      lastMessagePath,
      leanMode,
      stateDir,
      skipLeanSync,
      safeDirectories,
      callbacks,
    });
  }
}
