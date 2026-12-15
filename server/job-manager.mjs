import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { evaluateContextPressure } from './context-guard.mjs';
import { buildExecutionAudit, truncateText } from './event-normalizer.mjs';
import { buildContinuePrompt, buildOrchestratorPrompt } from './prompt-builder.mjs';
import { TraceStore } from './trace-store.mjs';
import {
  applyWorktreePatch,
  captureChanges,
  checkOutOfScope,
  cleanupWorktree,
  createWorktree,
  inspectRepo,
} from './worktree.mjs';
import { ExecBackend } from './backends/exec-backend.mjs';
import { AppServerBackend } from './backends/app-server-backend.mjs';

function makeJobId() {
  return `job_${crypto.randomBytes(4).toString('hex')}`;
}

export class JobManager {
  constructor(options = {}) {
    this.config = { ...getConfig(), ...options };
    this.getHostWorkspaceRoot = options.getHostWorkspaceRoot || null;
    this.traceStore = new TraceStore(this.config.stateDir);
    this.execBackend = options.backend || new ExecBackend(this.config);
    this.appServerBackend = options.appServerBackend || new AppServerBackend(this.config);
    this.jobs = new Map(); // job_id -> job record
  }

  _isPathInside(candidatePath, rootPath) {
    const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
    const c = norm(candidatePath);
    const r = norm(rootPath);
    if (c === r) return true;
    const rel = path.relative(r, c);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  }

  async _resolveTargetCwd({ requestedCwd, parentMeta = null, preferParentWorktree = false } = {}) {
    const hostRoot = this.getHostWorkspaceRoot ? await this.getHostWorkspaceRoot() : null;
    const raw = typeof requestedCwd === 'string' ? requestedCwd.trim() : '';

    let resolved = null;
    if (raw) {
      if (path.isAbsolute(raw)) {
        resolved = path.resolve(raw);
      } else {
        const anchor = hostRoot || parentMeta?.base_cwd || parentMeta?.cwd || this.config.defaultCwd || null;
        if (!anchor) {
          throw new Error(
            `cwd must be an absolute path matching Antigravity's active workspace (got relative path "${raw}" with no host workspace root).`,
          );
        }
        resolved = path.resolve(anchor, raw);
      }
    } else {
      if (preferParentWorktree && parentMeta?.worktree_path) {
        resolved = path.resolve(parentMeta.worktree_path);
      } else if (parentMeta?.cwd && !hostRoot) {
        resolved = path.resolve(parentMeta.cwd);
      } else if (preferParentWorktree && parentMeta?.cwd) {
        resolved = path.resolve(parentMeta.cwd);
      } else if (hostRoot) {
        resolved = path.resolve(hostRoot);
      } else if (parentMeta?.base_cwd) {
        resolved = path.resolve(parentMeta.base_cwd);
      } else if (this.config.defaultCwd) {
        resolved = path.resolve(this.config.defaultCwd);
      } else {
        throw new Error(
          "Unable to determine Antigravity workspace directory. Pass Antigravity's current active workspace absolute path as 'cwd'.",
        );
      }
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Working directory does not exist or is not a directory: ${resolved}`);
    }

    let cwdMismatchWarning = null;
    if (hostRoot) {
      const worktreesDir = path.join(this.config.stateDir, 'worktrees');
      if (!this._isPathInside(resolved, hostRoot) && !this._isPathInside(resolved, worktreesDir)) {
        cwdMismatchWarning = `Requested cwd (${resolved}) is outside Antigravity host workspace (${hostRoot})`;
      }
    }

    return { cwd: resolved, hostRoot, cwdMismatchWarning };
  }

  _selectBackend(backendName) {
    const name = backendName || this.config.defaultBackend || 'exec';
    if (name === 'app-server') {
      return { name: 'app-server', impl: this.appServerBackend };
    }
    return { name: 'exec', impl: this.execBackend };
  }

  _activeCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') count += 1;
    }
    return count;
  }

  _assertConcurrency() {
    const active = this._activeCount();
    if (active >= this.config.maxConcurrency) {
      throw new Error(
        `Max concurrency (${this.config.maxConcurrency}) reached with ${active} active Codex jobs. Wait or cancel an active job first.`,
      );
    }
  }

  _findParentByThreadId(threadId) {
    const history = this.traceStore.listHistory({ thread_id: threadId, limit: 100 });
    if (history.length === 0) return null;
    const latest = history[0];
    const meta = this.traceStore.getRunMeta(latest.job_id);
    return {
      latestMeta: meta,
      turnCount: history.length,
      priorRuns: history,
    };
  }

  _formatJobReport(job) {
    const elapsedMs = job.ended_at
      ? Date.parse(job.ended_at) - Date.parse(job.started_at)
      : Date.now() - Date.parse(job.started_at);

    if (job.status === 'running') {
      return {
        job_id: job.job_id,
        thread_id: job.runCtx.liveStats.thread_id || job.thread_id || null,
        status: 'running',
        action: job.action,
        backend: job.backend,
        lean_mode: job.lean_mode,
        elapsed_ms: elapsedMs,
        cwd: job.execCwd,
        workspace_mode: job.workspace_mode,
        worktree_path: job.worktree_path || null,
        live_progress: {
          events_so_far: job.runCtx.seqCounter,
          command_count: job.runCtx.liveStats.command_count,
          file_change_count: job.runCtx.liveStats.file_change_count,
          error_count: job.runCtx.liveStats.error_count,
          latest_summary: job.runCtx.liveStats.latest_summary,
        },
        artifacts: job.runCtx.meta.artifacts,
      };
    }

    return {
      job_id: job.job_id,
      thread_id: job.thread_id || null,
      parent_job_id: job.parent_job_id || null,
      turn_number: job.turn_number || 1,
      action: job.action,
      backend: job.backend,
      lean_mode: job.lean_mode,
      provider: job.provider || null,
      model: job.model || null,
      status: job.status,
      exit_code: job.exit_code,
      duration_ms: job.duration_ms ?? elapsedMs,
      cwd: job.execCwd,
      base_cwd: job.base_cwd,
      workspace_mode: job.workspace_mode,
      worktree_path: job.worktree_path || null,
      branch_name: job.branch_name || null,
      handback: job.handback,
      host_facts: job.host_facts,
      execution_audit: job.execution_audit,
      context_metrics: job.context_metrics,
      lean_info: job.lean_info || null,
      artifacts: job.runCtx.meta.artifacts,
    };
  }

  async _launchJob({
    action,
    goal,
    baseCwd,
    execCwd,
    workspaceMode,
    worktreeInfo,
    repoInfo,
    hostRoot = null,
    cwdMismatchWarning = null,
    ownedPaths = [],
    readonlyPaths = [],
    parentJobId = null,
    turnNumber = 1,
    priorRuns = [],
    initialThreadId = null,
    promptText,
    model,
    provider,
    profile,
    leanMode,
    backendName,
    sandbox,
    waitSeconds,
    startFn,
  }) {
    const jobId = makeJobId();
    const startedAt = new Date().toISOString();

    const runCtx = this.traceStore.initRun(
      {
        job_id: jobId,
        thread_id: initialThreadId,
        parent_job_id: parentJobId,
        turn_number: turnNumber,
        action,
        backend: backendName,
        lean_mode: leanMode,
        provider: provider || null,
        profile: profile || null,
        goal,
        cwd: execCwd,
        base_cwd: baseCwd,
        host_workspace_root: hostRoot,
        repo_root: repoInfo?.repo_root || null,
        workspace_mode: workspaceMode,
        worktree_path: worktreeInfo?.worktree_path || null,
        branch_name: worktreeInfo?.branch_name || null,
        owned_paths: ownedPaths,
        readonly_paths: readonlyPaths,
        model: model || this.config.defaultModel || 'default',
        sandbox: sandbox || this.config.defaultSandbox,
        status: 'running',
        started_at: startedAt,
      },
      promptText,
    );

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const job = {
      job_id: jobId,
      thread_id: initialThreadId,
      parent_job_id: parentJobId,
      turn_number: turnNumber,
      action,
      backend: backendName,
      lean_mode: leanMode,
      provider: provider || null,
      model: model || this.config.defaultModel || 'default',
      status: 'running',
      started_at: startedAt,
      ended_at: null,
      duration_ms: null,
      exit_code: null,
      base_cwd: baseCwd,
      execCwd,
      repo_root: repoInfo?.repo_root || null,
      workspace_mode: workspaceMode,
      worktree_path: worktreeInfo?.worktree_path || null,
      branch_name: worktreeInfo?.branch_name || null,
      owned_paths: ownedPaths,
      readonly_paths: readonlyPaths,
      baseline_dirty_files: repoInfo?.dirty_files || [],
      baseline_dirty_snapshot: repoInfo?.dirty_snapshot || null,
      runCtx,
      handback: null,
      host_facts: null,
      execution_audit: null,
      context_metrics: null,
      lean_info: null,
      handle: null,
      cancelFn: null,
      donePromise,
      pid: null,
    };

    this.jobs.set(jobId, job);

    const handle = startFn(runCtx, {
      onEvent: (rawLine, parsedObj) => {
        const norm = this.traceStore.appendRawEvent(runCtx, rawLine, parsedObj);
        if (norm.thread_id) {
          job.thread_id = norm.thread_id;
        }
      },
      onStderr: (chunk) => {
        this.traceStore.appendStderr(runCtx, chunk);
      },
    });

    job.handle = handle;
    job.cancelFn = handle.cancel;
    job.pid = handle.pid;
    job.lean_info = handle.leanInfo || null;

    handle.promise
      .then(async (res) => {
        const endedAt = new Date().toISOString();
        const durationMs = Date.parse(endedAt) - Date.parse(startedAt);
        const finalStatus = res.cancelled ? 'cancelled' : res.exitCode === 0 ? 'completed' : 'failed';

        let changes;
        let captureError = null;
        try {
          changes = await captureChanges({
            cwd: execCwd,
            baselineDirtyFiles: workspaceMode === 'worktree' ? [] : job.baseline_dirty_files,
            baselineDirtySnapshot: workspaceMode === 'worktree' ? null : job.baseline_dirty_snapshot,
          });
        } catch (err) {
          captureError = err.message || String(err);
          this.traceStore.appendStderr(runCtx, `\n[codex-orchestrator] captureChanges error (handback preserved): ${err.stack || err.message}\n`);
          changes = {
            is_git_repo: repoInfo?.is_git_repo ?? false,
            changed_files: [],
            diff_stat: '',
            patch_text: '',
            patch_truncated: false,
            skipped_untracked_inline_count: 0,
            head_commit: repoInfo?.head_commit ?? null,
          };
        }
        const scopeCheck = checkOutOfScope(changes.changed_files, ownedPaths, readonlyPaths);
        const hostFacts = {
          is_git_repo: changes.is_git_repo,
          head_commit: changes.head_commit,
          changed_files: changes.changed_files,
          diff_stat: changes.diff_stat,
          out_of_scope_edits: scopeCheck.out_of_scope_edits,
          ...(changes.patch_truncated ? { patch_truncated: true } : {}),
          ...(changes.skipped_untracked_inline_count > 0
            ? { skipped_untracked_inline_count: changes.skipped_untracked_inline_count }
            : {}),
          ...(captureError ? { capture_error: captureError } : {}),
          ...(cwdMismatchWarning ? { cwd_mismatch_warning: cwdMismatchWarning } : {}),
        };
        const executionAudit = buildExecutionAudit(runCtx.timelineEvents);
        if (!executionAudit.usage && res.usage) {
          executionAudit.usage = res.usage;
        }
        if (res.leanInfo) {
          job.lean_info = res.leanInfo;
        }

        job.status = finalStatus;
        job.ended_at = endedAt;
        job.duration_ms = durationMs;
        job.exit_code = res.exitCode;
        job.handback = res.handback;
        job.host_facts = hostFacts;
        job.execution_audit = executionAudit;
        if (!job.thread_id && runCtx.liveStats.thread_id) {
          job.thread_id = runCtx.liveStats.thread_id;
        }

        let rawEventsBytes = 0;
        try {
          rawEventsBytes = fs.statSync(runCtx.files.rawEventsPath).size;
        } catch {
          rawEventsBytes = 0;
        }

        // Compute provisional compact payload size before attaching context_metrics
        const provisionalPayloadBytes = Buffer.byteLength(
          JSON.stringify({
            handback: res.handback,
            host_facts: hostFacts,
            execution_audit: executionAudit,
          }),
          'utf8',
        );

        const contextMetrics = evaluateContextPressure({
          usage: executionAudit.usage,
          turnNumber,
          priorRuns,
          handback: res.handback,
          hostFacts,
          rawEventsBytes,
          compactPayloadBytes: provisionalPayloadBytes,
          config: this.config,
        });
        job.context_metrics = contextMetrics;

        this.traceStore.finalizeRun(runCtx, {
          meta: {
            thread_id: job.thread_id,
            status: finalStatus,
            ended_at: endedAt,
            duration_ms: durationMs,
            exit_code: res.exitCode,
            usage: executionAudit.usage,
            context_metrics: contextMetrics,
            lean_info: job.lean_info,
          },
          handback: res.handback,
          hostFacts,
          patchText: changes.patch_text,
        });

        resolveDone(job);
      })
      .catch((err) => {
        const endedAt = new Date().toISOString();
        const durationMs = Date.parse(endedAt) - Date.parse(startedAt);
        this.traceStore.appendStderr(runCtx, `\n[codex-orchestrator] Spawn error: ${err.stack || err.message}\n`);

        const fallbackHandback = {
          status: 'failed',
          summary: `Failed to execute Codex CLI: ${err.message}`,
          completed_steps: [],
          remaining_steps: [],
          files_changed: [],
          verification: [],
          replan_trigger_hit: null,
          questions_for_orchestrator: [],
          pitfalls_discovered: [],
        };
        const hostFacts = {
          is_git_repo: repoInfo?.is_git_repo ?? false,
          head_commit: repoInfo?.head_commit ?? null,
          changed_files: [],
          diff_stat: '',
          out_of_scope_edits: [],
        };
        const executionAudit = buildExecutionAudit(runCtx.timelineEvents);
        const contextMetrics = evaluateContextPressure({
          usage: executionAudit.usage,
          turnNumber,
          priorRuns,
          handback: fallbackHandback,
          hostFacts,
          rawEventsBytes: 0,
          compactPayloadBytes: Buffer.byteLength(JSON.stringify(fallbackHandback), 'utf8'),
          config: this.config,
        });

        job.status = 'failed';
        job.ended_at = endedAt;
        job.duration_ms = durationMs;
        job.exit_code = 1;
        job.handback = fallbackHandback;
        job.host_facts = hostFacts;
        job.execution_audit = executionAudit;
        job.context_metrics = contextMetrics;

        this.traceStore.finalizeRun(runCtx, {
          meta: {
            thread_id: job.thread_id,
            status: 'failed',
            ended_at: endedAt,
            duration_ms: durationMs,
            exit_code: 1,
            error: err.message,
            context_metrics: contextMetrics,
          },
          handback: fallbackHandback,
          hostFacts,
          patchText: '',
        });

        resolveDone(job);
      });

    const effectiveWait = waitSeconds ?? this.config.defaultWaitSeconds;
    if (effectiveWait > 0) {
      await Promise.race([
        donePromise,
        new Promise((resolve) => {
          const t = setTimeout(resolve, effectiveWait * 1000);
          t.unref();
        }),
      ]);
    }

    return this._formatJobReport(job);
  }

  async dispatchRun(params) {
    this._assertConcurrency();
    const { cwd: baseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      preferParentWorktree: false,
    });

    const repoInfo = await inspectRepo(baseCwd);
    const workspaceMode = params.workspace_mode || 'inherit';
    let execCwd = baseCwd;
    let worktreeInfo = null;

    if (workspaceMode === 'worktree') {
      if (!repoInfo.is_git_repo) {
        throw new Error(`workspace_mode="worktree" requires a Git repository, but ${baseCwd} is not a git repo.`);
      }
      const preJobId = makeJobId();
      worktreeInfo = await createWorktree({
        repoRoot: repoInfo.repo_root,
        stateDir: this.config.stateDir,
        jobId: preJobId,
        baseRef: params.base_ref || 'HEAD',
      });
      execCwd = worktreeInfo.worktree_path;
    }

    const promptText = buildOrchestratorPrompt({
      ...params,
      cwd: execCwd,
      workspace_mode: workspaceMode,
    });

    const sandbox = params.sandbox || this.config.defaultSandbox;
    const model = params.model || this.config.defaultModel || undefined;
    const provider = params.provider || this.config.defaultProvider || undefined;
    const leanMode = params.lean_mode ?? this.config.defaultLeanMode;
    const { name: backendName, impl: backendImpl } = this._selectBackend(params.backend);
    const skipGitCheck = params.skip_git_repo_check ?? !repoInfo.is_git_repo;

    return this._launchJob({
      action: 'run',
      goal: params.goal,
      baseCwd,
      execCwd,
      workspaceMode,
      worktreeInfo,
      repoInfo,
      hostRoot,
      cwdMismatchWarning,
      ownedPaths: params.owned_paths || [],
      readonlyPaths: params.readonly_paths || [],
      parentJobId: null,
      turnNumber: 1,
      priorRuns: [],
      initialThreadId: null,
      promptText,
      model,
      provider,
      profile: params.profile,
      leanMode,
      backendName,
      sandbox,
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startRun(
          {
            cwd: execCwd,
            promptText,
            schemaPath: this.config.handbackSchemaPath,
            lastMessagePath: runCtx.files.lastMessagePath,
            sandbox,
            approveForMe: params.approve_for_me ?? true,
            skipGitRepoCheck: skipGitCheck,
            model,
            provider,
            profile: params.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: params.reasoning_effort,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchContinue(params) {
    this._assertConcurrency();
    const { thread_id } = params;
    if (!thread_id) throw new Error('thread_id is required for codex_continue');

    const parent = this._findParentByThreadId(thread_id);
    const { cwd: execCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      parentMeta: parent?.latestMeta || null,
      preferParentWorktree: true,
    });
    const baseCwd = path.resolve(parent?.latestMeta?.base_cwd || execCwd);
    const repoInfo = await inspectRepo(execCwd);
    const skipGitCheck = params.skip_git_repo_check ?? !repoInfo.is_git_repo;

    const promptText = buildContinuePrompt(params);
    const model = params.model || parent?.latestMeta?.model || this.config.defaultModel || undefined;
    const provider = params.provider || parent?.latestMeta?.provider || this.config.defaultProvider || undefined;
    const leanMode = params.lean_mode ?? parent?.latestMeta?.lean_mode ?? this.config.defaultLeanMode;
    const { name: backendName, impl: backendImpl } = this._selectBackend(
      params.backend || parent?.latestMeta?.backend,
    );

    return this._launchJob({
      action: 'continue',
      goal: params.review_feedback,
      baseCwd,
      execCwd,
      workspaceMode: parent?.latestMeta?.workspace_mode || 'inherit',
      worktreeInfo: parent?.latestMeta?.worktree_path
        ? {
            worktree_path: parent.latestMeta.worktree_path,
            branch_name: parent.latestMeta.branch_name,
          }
        : null,
      repoInfo,
      hostRoot,
      cwdMismatchWarning,
      ownedPaths: params.owned_paths || parent?.latestMeta?.owned_paths || [],
      readonlyPaths: params.readonly_paths || parent?.latestMeta?.readonly_paths || [],
      parentJobId: parent?.latestMeta?.job_id || null,
      turnNumber: (parent?.turnCount || 1) + 1,
      priorRuns: parent?.priorRuns || [],
      initialThreadId: thread_id,
      promptText,
      model: model === 'default' ? undefined : model,
      provider,
      profile: params.profile || parent?.latestMeta?.profile,
      leanMode,
      backendName,
      sandbox: parent?.latestMeta?.sandbox || this.config.defaultSandbox,
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startContinue(
          {
            cwd: execCwd,
            threadId: thread_id,
            promptText,
            schemaPath: this.config.handbackSchemaPath,
            lastMessagePath: runCtx.files.lastMessagePath,
            skipGitRepoCheck: skipGitCheck,
            model: model === 'default' ? undefined : model,
            provider,
            profile: params.profile || parent?.latestMeta?.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: params.reasoning_effort,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchFork(params) {
    this._assertConcurrency();
    const { thread_id } = params;
    if (!thread_id) throw new Error('thread_id is required for codex_fork');

    const parent = this._findParentByThreadId(thread_id);
    const { cwd: baseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      parentMeta: parent?.latestMeta || null,
      preferParentWorktree: false,
    });
    const repoInfo = await inspectRepo(baseCwd);
    const workspaceMode = params.workspace_mode || 'inherit';
    let execCwd = baseCwd;
    let worktreeInfo = null;

    if (workspaceMode === 'worktree') {
      if (!repoInfo.is_git_repo) {
        throw new Error(`workspace_mode="worktree" requires a Git repository, but ${baseCwd} is not a git repo.`);
      }
      const preJobId = makeJobId();
      worktreeInfo = await createWorktree({
        repoRoot: repoInfo.repo_root,
        stateDir: this.config.stateDir,
        jobId: preJobId,
        baseRef: params.base_ref || 'HEAD',
      });
      execCwd = worktreeInfo.worktree_path;
    }

    const promptText = buildOrchestratorPrompt({
      ...params,
      cwd: execCwd,
      workspace_mode: workspaceMode,
    });
    const model = params.model || parent?.latestMeta?.model || this.config.defaultModel || undefined;
    const provider = params.provider || parent?.latestMeta?.provider || this.config.defaultProvider || undefined;
    const leanMode = params.lean_mode ?? parent?.latestMeta?.lean_mode ?? this.config.defaultLeanMode;
    const { name: backendName, impl: backendImpl } = this._selectBackend(
      params.backend || parent?.latestMeta?.backend,
    );
    const skipGitCheck = params.skip_git_repo_check ?? !repoInfo.is_git_repo;

    return this._launchJob({
      action: 'fork',
      goal: params.goal,
      baseCwd,
      execCwd,
      workspaceMode,
      worktreeInfo,
      repoInfo,
      hostRoot,
      cwdMismatchWarning,
      ownedPaths: params.owned_paths || [],
      readonlyPaths: params.readonly_paths || [],
      parentJobId: parent?.latestMeta?.job_id || null,
      turnNumber: 1,
      priorRuns: [],
      initialThreadId: null, // Fork yields a new thread_id
      promptText,
      model: model === 'default' ? undefined : model,
      provider,
      profile: params.profile || parent?.latestMeta?.profile,
      leanMode,
      backendName,
      sandbox: params.sandbox || this.config.defaultSandbox,
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startFork(
          {
            cwd: execCwd,
            threadId: thread_id,
            promptText,
            schemaPath: this.config.handbackSchemaPath,
            lastMessagePath: runCtx.files.lastMessagePath,
            skipGitRepoCheck: skipGitCheck,
            model: model === 'default' ? undefined : model,
            provider,
            profile: params.profile || parent?.latestMeta?.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: params.reasoning_effort,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchReview(params) {
    this._assertConcurrency();
    const { cwd: baseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      preferParentWorktree: false,
    });
    const repoInfo = await inspectRepo(baseCwd);
    const skipGitCheck = params.skip_git_repo_check ?? !repoInfo.is_git_repo;
    const model = params.model || this.config.defaultModel || undefined;
    const provider = params.provider || this.config.defaultProvider || undefined;
    const leanMode = params.lean_mode ?? this.config.defaultLeanMode;
    const { name: backendName, impl: backendImpl } = this._selectBackend(params.backend);
    const promptText = params.instructions || '';

    return this._launchJob({
      action: 'review',
      goal: params.title || `Code review (${params.target || 'uncommitted'})`,
      baseCwd,
      execCwd: baseCwd,
      workspaceMode: 'inherit',
      worktreeInfo: null,
      repoInfo,
      hostRoot,
      cwdMismatchWarning,
      ownedPaths: [],
      readonlyPaths: [],
      parentJobId: null,
      turnNumber: 1,
      priorRuns: [],
      initialThreadId: null,
      promptText: promptText || `(codex exec review --${params.target || 'uncommitted'})`,
      model,
      provider,
      profile: params.profile,
      leanMode,
      backendName,
      sandbox: 'read-only',
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startReview(
          {
            cwd: baseCwd,
            target: params.target || 'uncommitted',
            baseBranch: params.base_branch,
            commitSha: params.commit_sha,
            title: params.title,
            promptText,
            lastMessagePath: runCtx.files.lastMessagePath,
            skipGitRepoCheck: skipGitCheck,
            model,
            provider,
            profile: params.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: params.reasoning_effort,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async waitForJobs({ job_ids, mode = 'all', timeout_seconds = 250 } = {}) {
    if (!Array.isArray(job_ids) || job_ids.length === 0) {
      throw new Error('job_ids array is required');
    }

    const targets = job_ids.map((id) => {
      const mem = this.jobs.get(id);
      if (mem) return { id, mem };
      const disk = this.traceStore.getRunMeta(id);
      if (disk) return { id, disk };
      throw new Error(`Unknown job_id: ${id}`);
    });

    const runningPromises = targets
      .filter((t) => t.mem && t.mem.status === 'running')
      .map((t) => t.mem.donePromise);

    if (runningPromises.length > 0 && timeout_seconds > 0) {
      const waitRace = mode === 'any' ? Promise.race(runningPromises) : Promise.all(runningPromises);
      await Promise.race([
        waitRace,
        new Promise((resolve) => {
          const t = setTimeout(resolve, timeout_seconds * 1000);
          t.unref();
        }),
      ]);
    }

    const results = targets.map((t) => {
      if (t.mem) return this._formatJobReport(t.mem);
      return t.disk;
    });

    const stillRunning = results.filter((r) => r.status === 'running').map((r) => r.job_id);
    return {
      mode,
      all_done: stillRunning.length === 0,
      still_running: stillRunning,
      jobs: results,
    };
  }

  getStatus({ job_id, include_recent_events = 10 } = {}) {
    if (job_id) {
      const mem = this.jobs.get(job_id);
      if (mem) {
        const report = this._formatJobReport(mem);
        const recent = mem.runCtx.timelineEvents.slice(-Math.max(0, include_recent_events));
        return { ...report, recent_events: recent };
      }
      const disk = this.traceStore.getRunMeta(job_id);
      if (!disk) throw new Error(`Unknown job_id: ${job_id}`);
      const tl = this.traceStore.getTimeline({ job_id, limit: 1000 });
      return {
        ...disk,
        recent_events: tl.events.slice(-Math.max(0, include_recent_events)),
      };
    }

    const active = [];
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        active.push(this._formatJobReport(job));
      }
    }
    const recentHistory = this.traceStore.listHistory({ limit: 15 });
    return {
      active_count: active.length,
      max_concurrency: this.config.maxConcurrency,
      active_jobs: active,
      recent_history: recentHistory,
    };
  }

  async manageJob({ action, job_id, message, max_chars = 20000 } = {}) {
    if (!job_id) throw new Error('job_id is required');
    const mem = this.jobs.get(job_id);
    const meta = mem ? mem.runCtx.meta : this.traceStore.getRunMeta(job_id);
    if (!meta) throw new Error(`Unknown job_id: ${job_id}`);

    if (action === 'steer') {
      if (!mem || mem.status !== 'running') {
        throw new Error(`Job ${job_id} is not running.`);
      }
      if (!mem.handle?.supportsLiveControl || typeof mem.handle.steer !== 'function') {
        throw new Error(`Job ${job_id} is using backend="${mem.backend}". Live steer requires backend="app-server".`);
      }
      if (!message || !String(message).trim()) {
        throw new Error('message is required for action="steer"');
      }
      const result = await mem.handle.steer(String(message));
      return { job_id, action, steered: true, result };
    }

    if (action === 'interrupt') {
      if (!mem || mem.status !== 'running') {
        return { job_id, action, status: mem?.status || meta.status, message: 'Job is not running.' };
      }
      if (mem.handle?.supportsLiveControl && typeof mem.handle.interrupt === 'function') {
        await mem.handle.interrupt();
        await Promise.race([
          mem.donePromise,
          new Promise((resolve) => {
            const t = setTimeout(resolve, 5000);
            t.unref();
          }),
        ]);
        return { job_id, action, status: mem.status };
      }
      throw new Error(`Job ${job_id} is using backend="${mem.backend}". Live interrupt requires backend="app-server" (use action="cancel" for exec).`);
    }

    if (action === 'compact') {
      if (!mem || mem.status !== 'running') {
        throw new Error(`Job ${job_id} is not running.`);
      }
      if (!mem.handle?.supportsLiveControl || typeof mem.handle.compact !== 'function') {
        throw new Error(`Job ${job_id} is using backend="${mem.backend}". Live compact requires backend="app-server".`);
      }
      const result = await mem.handle.compact();
      return { job_id, action, compacted: true, result };
    }

    if (action === 'cancel') {
      if (!mem || mem.status !== 'running') {
        return { job_id, action, status: mem?.status || meta.status, message: 'Job is not running.' };
      }
      mem.cancelFn?.();
      await Promise.race([
        mem.donePromise,
        new Promise((resolve) => {
          const t = setTimeout(resolve, 5000);
          t.unref();
        }),
      ]);
      return { job_id, action, status: mem.status };
    }

    if (action === 'diff') {
      const patchPath = meta.artifacts?.changes_patch;
      let patchText = '';
      if (patchPath && fs.existsSync(patchPath)) {
        patchText = fs.readFileSync(patchPath, 'utf8');
      }
      const handbackFile = meta.artifacts?.handback_json;
      let hostFacts = mem?.host_facts || null;
      if (!hostFacts && handbackFile && fs.existsSync(handbackFile)) {
        try {
          hostFacts = JSON.parse(fs.readFileSync(handbackFile, 'utf8')).host_facts;
        } catch {
          hostFacts = null;
        }
      }
      return {
        job_id,
        diff_stat: hostFacts?.diff_stat || '',
        changed_files: hostFacts?.changed_files || [],
        out_of_scope_edits: hostFacts?.out_of_scope_edits || [],
        patch_path: patchPath,
        truncated: patchText.length > max_chars,
        patch_text: truncateText(patchText, max_chars),
      };
    }

    if (action === 'apply') {
      if (meta.workspace_mode !== 'worktree') {
        throw new Error(`Job ${job_id} ran in workspace_mode="${meta.workspace_mode}", not "worktree".`);
      }
      if (mem && mem.status === 'running') {
        throw new Error(`Job ${job_id} is still running; wait or cancel before applying.`);
      }
      const repoRoot = meta.repo_root || meta.base_cwd;
      const patchPath = meta.artifacts?.changes_patch;
      const res = await applyWorktreePatch({ repoRoot, patchPath });
      return { job_id, action, repo_root: repoRoot, ...res };
    }

    if (action === 'cleanup') {
      if (mem && mem.status === 'running') {
        throw new Error(`Job ${job_id} is still running; cancel it before cleanup.`);
      }
      if (meta.workspace_mode !== 'worktree') {
        return { job_id, action, cleaned: true, message: 'No worktree to clean up.' };
      }
      const res = await cleanupWorktree({
        repoRoot: meta.repo_root || meta.base_cwd,
        worktreePath: meta.worktree_path,
        branchName: meta.branch_name,
      });
      return { job_id, action, ...res };
    }

    throw new Error(`Unsupported manage action: ${action}`);
  }

  traceQuery(params) {
    const { action } = params;
    if (action === 'history') {
      return {
        runs: this.traceStore.listHistory({
          thread_id: params.thread_id,
          cwd: params.cwd,
          status: params.status,
          since: params.since,
          limit: params.limit ?? 20,
        }),
      };
    }
    if (action === 'timeline') {
      return this.traceStore.getTimeline({
        job_id: params.job_id,
        thread_id: params.thread_id,
        categories: params.categories,
        since_seq: params.since_seq ?? 0,
        limit: params.limit ?? 50,
      });
    }
    if (action === 'event') {
      if (!params.job_id) throw new Error('job_id is required for event action');
      return this.traceStore.getEventDetail(params.job_id, {
        seq: params.seq,
        raw_line: params.raw_line,
      });
    }
    if (action === 'search') {
      return this.traceStore.searchTraces({
        query: params.query,
        regex: params.regex ?? false,
        scope: params.scope ?? 'all',
        job_id: params.job_id,
        thread_id: params.thread_id,
        categories: params.categories,
        limit: params.limit ?? 30,
      });
    }
    if (action === 'audit') {
      if (!params.job_id) throw new Error('job_id is required for audit action');
      const mem = this.jobs.get(params.job_id);
      const activeRunCtx = mem && mem.status === 'running' ? mem.runCtx : null;
      return this.traceStore.readAuditMarkdown(
        params.job_id,
        {
          start_line: params.start_line ?? 1,
          end_line: params.end_line ?? 200,
        },
        activeRunCtx,
      );
    }
    throw new Error(`Unsupported trace action: ${action}`);
  }
}
