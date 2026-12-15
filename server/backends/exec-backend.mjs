import fs from 'node:fs';
import { spawn, execFile } from 'node:child_process';
import { CodexBackend } from './base.mjs';
import { prepareCodexSpawn } from '../config.mjs';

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

export function parseHandbackFallback(lastMsgPath, lastAgentText, exitCode, cancelled) {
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
        return parsed;
      }
    } catch {
      // Fall through to synthesized structured wrapper
    }
  }

  return {
    status: cancelled ? 'blocked' : exitCode === 0 ? 'completed' : 'failed',
    summary: rawText || (cancelled ? 'Execution cancelled by orchestrator.' : `Codex exited with code ${exitCode}.`),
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

export class ExecBackend extends CodexBackend {
  constructor(config = {}) {
    super();
    this.config = config;
  }

  _spawnCodex({ args, cwd, promptText, lastMessagePath, leanMode, stateDir, callbacks }) {
    const prepared = prepareCodexSpawn({
      explicitBin: this.config.codexBin,
      leanMode: leanMode ?? this.config.defaultLeanMode ?? true,
      stateDir: stateDir ?? this.config.stateDir,
    });
    const fullArgs = [...prepared.prefixArgs, ...args];

    const child = spawn(prepared.command, fullArgs, {
      cwd,
      env: prepared.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutBuffer = '';
    let lastAgentText = '';
    let cancelled = false;
    let settled = false;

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

        const exitCode = code ?? (cancelled ? 130 : 1);
        const handback = parseHandbackFallback(lastMessagePath, lastAgentText, exitCode, cancelled);

        resolve({
          exitCode,
          signal,
          cancelled,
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
        cancelled = true;
        killProcessTree(child);
      },
    };
  }

  _buildCommonConfigArgs({ model, provider, profile, reasoningEffort, extraConfig }) {
    const args = [];
    if (profile) {
      args.push('-p', profile);
    }
    if (model) {
      args.push('-m', model);
    }
    if (provider) {
      args.push('-c', `model_provider="${provider}"`);
    }
    if (reasoningEffort) {
      args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    }
    if (Array.isArray(extraConfig)) {
      for (const kv of extraConfig) {
        args.push('-c', kv);
      }
    }
    return args;
  }

  startRun(spec, callbacks) {
    const {
      cwd,
      promptText,
      schemaPath,
      lastMessagePath,
      sandbox = 'workspace-write',
      approveForMe = true,
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      extraConfig,
    } = spec;

    const args = [
      '-C', cwd,
      'exec',
      '--json',
      '--output-schema', schemaPath,
      '-o', lastMessagePath,
    ];
    if (approveForMe && sandbox === 'workspace-write') {
      args.push('--approve-for-me');
    } else {
      args.push('-s', sandbox);
      if (!hasConfigKey(extraConfig, 'approval_policy')) {
        args.push('-c', 'approval_policy="never"');
      }
    }
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    args.push(...this._buildCommonConfigArgs({ model, provider, profile, reasoningEffort, extraConfig }));
    args.push('-');

    return this._spawnCodex({
      args,
      cwd,
      promptText,
      lastMessagePath,
      leanMode,
      stateDir,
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
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      extraConfig,
    } = spec;

    const args = [
      '-C', cwd,
      'exec', 'resume',
      '--json',
      '--output-schema', schemaPath,
      '-o', lastMessagePath,
    ];
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    if (!hasConfigKey(extraConfig, 'approval_policy')) {
      args.push('-c', 'approval_policy="never"');
    }
    args.push(...this._buildCommonConfigArgs({ model, provider, profile, reasoningEffort, extraConfig }));
    args.push(threadId, '-');

    return this._spawnCodex({
      args,
      cwd,
      promptText,
      lastMessagePath,
      leanMode,
      stateDir,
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
      skipGitRepoCheck = false,
      model,
      provider,
      profile,
      leanMode,
      stateDir,
      reasoningEffort,
      extraConfig,
    } = spec;

    const args = [
      '-C', cwd,
      'exec', 'fork',
      '--json',
      '--output-schema', schemaPath,
      '-o', lastMessagePath,
    ];
    if (skipGitRepoCheck) {
      args.push('--skip-git-repo-check');
    }
    if (!hasConfigKey(extraConfig, 'approval_policy')) {
      args.push('-c', 'approval_policy="never"');
    }
    args.push(...this._buildCommonConfigArgs({ model, provider, profile, reasoningEffort, extraConfig }));
    args.push(threadId, '-');

    return this._spawnCodex({
      args,
      cwd,
      promptText,
      lastMessagePath,
      leanMode,
      stateDir,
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
      extraConfig,
    } = spec;

    const args = [
      '-C', cwd,
      'exec', 'review',
      '--json',
      '-o', lastMessagePath,
    ];
    if (target === 'base' && baseBranch) {
      args.push('--base', baseBranch);
    } else if (target === 'commit' && commitSha) {
      args.push('--commit', commitSha);
    } else {
      args.push('--uncommitted');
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
    args.push(...this._buildCommonConfigArgs({ model, provider, profile, reasoningEffort, extraConfig }));
    if (promptText && promptText.trim()) {
      args.push('-');
    }

    return this._spawnCodex({
      args,
      cwd,
      promptText: promptText && promptText.trim() ? promptText : null,
      lastMessagePath,
      leanMode,
      stateDir,
      callbacks,
    });
  }
}
