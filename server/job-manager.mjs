import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { evaluateContextPressure, readSessionLastTokenUsage } from './context-guard.mjs';
import { buildExecutionAudit, truncateText } from './event-normalizer.mjs';
import { syncLeanCodexHome, detectSourceCodexHome } from './lean-home.mjs';
import { buildContinuePrompt, buildOrchestratorPrompt } from './prompt-builder.mjs';
import { resolveRoleConfig } from './role-presets.mjs';
import { JobScheduler } from './scheduler.mjs';
import { TraceStore } from './trace-store.mjs';
import {
  applyBatchWorktreePatches,
  applyWorktreePatch,
  captureChanges,
  checkBatchPatchConflicts,
  checkOutOfScope,
  cleanupWorktree,
  createWorktree,
  detectOwnedPathOverlaps,
  dryRunBatchWorktreePatches,
  inspectRepo,
} from './worktree.mjs';
import { ExecBackend } from './backends/exec-backend.mjs';
import { AppServerBackend } from './backends/app-server-backend.mjs';

function makeJobId() {
  return `job_${crypto.randomBytes(4).toString('hex')}`;
}

function makeBatchId() {
  return `batch_${crypto.randomBytes(4).toString('hex')}`;
}

function isTerminalStatus(status) {
  return status !== 'running' && status !== 'queued';
}

export class JobManager {
  constructor(options = {}) {
    this.config = { ...getConfig(), ...options };
    this.getHostWorkspaceRoot = options.getHostWorkspaceRoot || null;
    this.traceStore = new TraceStore(this.config.stateDir);
    this.execBackend = options.backend || new ExecBackend(this.config);
    this.appServerBackend = options.appServerBackend || new AppServerBackend(this.config);
    this.scheduler = new JobScheduler({
      maxConcurrency: this.config.maxConcurrency,
      maxWriteConcurrency: this.config.maxWriteConcurrency,
      maxQueueSize: this.config.maxQueueSize,
      spawnStaggerMs: this.config.spawnStaggerMs,
    });
    this.jobs = new Map(); // job_id -> job record
    this.batches = new Map(); // batch_id -> batch record
    this._uiRev = 1;
    this._uiWaiters = new Set();
    this._uiCoalesceTimer = null;
  }

  _bumpUiRevNow() {
    this._uiRev += 1;
    if (this._uiWaiters.size > 0) {
      const waiters = Array.from(this._uiWaiters);
      this._uiWaiters.clear();
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // ignore
        }
      }
    }
  }

  _notifyUi(coalesceMs = 0) {
    if (coalesceMs <= 0) {
      if (this._uiCoalesceTimer) {
        clearTimeout(this._uiCoalesceTimer);
        this._uiCoalesceTimer = null;
      }
      this._bumpUiRevNow();
      return;
    }
    if (!this._uiCoalesceTimer) {
      this._uiCoalesceTimer = setTimeout(() => {
        this._uiCoalesceTimer = null;
        this._bumpUiRevNow();
      }, coalesceMs);
      this._uiCoalesceTimer.unref();
    }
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

  _queuedCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') count += 1;
    }
    return count;
  }

  _assertConcurrency({ allowQueue = true, isWrite = true } = {}) {
    if (!allowQueue && !this.scheduler.canStartImmediately({ isWrite })) {
      const stats = this.scheduler.getStats();
      throw new Error(
        `Max concurrency reached (active=${stats.active_total}/${stats.max_concurrency}, active_write=${stats.active_write}/${stats.max_write_concurrency}). Wait or cancel an active job, or omit allow_queue=false to queue.`,
      );
    }
    if (!this.scheduler.canAccept(1)) {
      const stats = this.scheduler.getStats();
      throw new Error(
        `Max queue capacity (${stats.max_queue_size}) reached (active=${stats.active_total}, queued=${stats.queued_count}). Wait or cancel an active job first.`,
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
    const baseTime = Date.parse(job.started_at || job.queued_at);
    const elapsedMs = job.ended_at
      ? Date.parse(job.ended_at) - baseTime
      : Date.now() - baseTime;

    if (job.status === 'queued') {
      return {
        job_id: job.job_id,
        thread_id: job.thread_id || null,
        batch_id: job.batch_id || null,
        role: job.role || 'worker',
        worker_name: job.worker_name || null,
        status: 'queued',
        action: job.action,
        backend: job.backend,
        lean_mode: job.lean_mode,
        queued_at: job.queued_at,
        elapsed_ms: elapsedMs,
        cwd: job.execCwd,
        workspace_mode: job.workspace_mode,
        worktree_path: job.worktree_path || null,
        depends_on: job.depends_on || [],
        artifacts: job.runCtx.meta.artifacts,
      };
    }

    if (job.status === 'running') {
      return {
        job_id: job.job_id,
        thread_id: job.runCtx.liveStats.thread_id || job.thread_id || null,
        batch_id: job.batch_id || null,
        role: job.role || 'worker',
        worker_name: job.worker_name || null,
        status: 'running',
        action: job.action,
        backend: job.backend,
        lean_mode: job.lean_mode,
        queue_wait_ms: job.queue_wait_ms ?? 0,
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
      batch_id: job.batch_id || null,
      role: job.role || 'worker',
      worker_name: job.worker_name || null,
      turn_number: job.turn_number || 1,
      action: job.action,
      backend: job.backend,
      lean_mode: job.lean_mode,
      provider: job.provider || null,
      model: job.model || null,
      status: job.status,
      exit_code: job.exit_code,
      queue_wait_ms: job.queue_wait_ms ?? 0,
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
    jobId: preAssignedJobId = null,
    action,
    goal,
    baseCwd,
    execCwd,
    workspaceMode,
    worktreeInfo,
    prepareWorktreeFn = null,
    repoInfo,
    hostRoot = null,
    cwdMismatchWarning = null,
    ownedPaths = null,
    readonlyPaths = [],
    parentJobId = null,
    batchId = null,
    batchTitle = null,
    role = 'worker',
    workerName = null,
    dependsOn = [],
    checkDependencies = null,
    buildPromptLate = null,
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
    addDirs = [],
    waitSeconds,
    startFn,
  }) {
    const jobId = preAssignedJobId || makeJobId();
    const queuedAt = new Date().toISOString();

    const runCtx = this.traceStore.initRun(
      {
        job_id: jobId,
        thread_id: initialThreadId,
        parent_job_id: parentJobId,
        batch_id: batchId,
        batch_title: batchTitle,
        role,
        worker_name: workerName,
        depends_on: dependsOn,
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
        add_dirs: Array.isArray(addDirs) ? addDirs : [],
        status: 'queued',
        started_at: queuedAt,
      },
      promptText || '',
    );

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const job = {
      job_id: jobId,
      thread_id: initialThreadId,
      parent_job_id: parentJobId,
      batch_id: batchId,
      batch_title: batchTitle,
      role,
      worker_name: workerName,
      depends_on: dependsOn,
      turn_number: turnNumber,
      action,
      backend: backendName,
      lean_mode: leanMode,
      provider: provider || null,
      model: model || this.config.defaultModel || 'default',
      status: 'queued',
      queued_at: queuedAt,
      queue_wait_ms: 0,
      started_at: queuedAt,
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
    this._notifyUi(0);

    const finalizeNonRun = (finalStatus, summaryText) => {
      const endedAt = new Date().toISOString();
      const durationMs = Date.parse(endedAt) - Date.parse(job.started_at || queuedAt);
      const fallbackHandback = {
        status: finalStatus === 'cancelled' ? 'blocked' : 'blocked',
        summary: summaryText,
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

      job.status = finalStatus;
      job.ended_at = endedAt;
      job.duration_ms = durationMs;
      job.exit_code = finalStatus === 'cancelled' ? 130 : 1;
      job.handback = fallbackHandback;
      job.host_facts = hostFacts;
      job.execution_audit = executionAudit;
      job.context_metrics = contextMetrics;

      this.traceStore.finalizeRun(runCtx, {
        meta: {
          thread_id: job.thread_id,
          status: finalStatus,
          started_at: job.started_at,
          ended_at: endedAt,
          duration_ms: durationMs,
          exit_code: job.exit_code,
          context_metrics: contextMetrics,
        },
        handback: fallbackHandback,
        hostFacts,
        patchText: '',
      });

      this._notifyUi(0);
      resolveDone(job);
    };

    job._finalizeQueuedCancel = (reason = 'Cancelled while queued.') => {
      finalizeNonRun('cancelled', reason);
    };

    const startCallback = async () => {
      if (job.status === 'cancelled' || job.status === 'skipped') {
        resolveDone(job);
        return;
      }

      const startIso = new Date().toISOString();
      job.started_at = startIso;
      job.queue_wait_ms = Math.max(0, Date.parse(startIso) - Date.parse(queuedAt));
      job.status = 'running';
      runCtx.meta.status = 'running';
      runCtx.meta.started_at = startIso;

      if (prepareWorktreeFn) {
        try {
          const wt = await prepareWorktreeFn();
          if (wt) {
            job.worktree_path = wt.worktree_path;
            job.branch_name = wt.branch_name;
            job.execCwd = wt.worktree_path;
            execCwd = wt.worktree_path;
            runCtx.meta.cwd = wt.worktree_path;
            runCtx.meta.worktree_path = wt.worktree_path;
            runCtx.meta.branch_name = wt.branch_name;
          }
        } catch (wtErr) {
          this.traceStore.appendStderr(runCtx, `\n[codex-orchestrator] Worktree creation error: ${wtErr.stack || wtErr.message}\n`);
          finalizeNonRun('failed', `Failed to create worktree: ${wtErr.message}`);
          return;
        }
      }

      let effectivePrompt = promptText;
      if (typeof buildPromptLate === 'function') {
        effectivePrompt = buildPromptLate({ execCwd });
        try {
          fs.writeFileSync(runCtx.files.promptPath, effectivePrompt || '', 'utf8');
        } catch {
          // ignore
        }
      }

      this._notifyUi(0);

      let handle;
      try {
        handle = startFn(runCtx, {
          onEvent: (rawLine, parsedObj) => {
            const norm = this.traceStore.appendRawEvent(runCtx, rawLine, parsedObj);
            if (norm.thread_id) {
              job.thread_id = norm.thread_id;
            }
            this._notifyUi(0);
          },
          onDelta: (delta) => {
            this.traceStore.applyLiveDelta(runCtx, delta);
            this._notifyUi(80);
          },
          onStderr: (chunk) => {
            this.traceStore.appendStderr(runCtx, chunk);
            this._notifyUi(150);
          },
        }, { execCwd, promptText: effectivePrompt });
      } catch (spawnSyncErr) {
        this.traceStore.appendStderr(runCtx, `\n[codex-orchestrator] Spawn error: ${spawnSyncErr.stack || spawnSyncErr.message}\n`);
        finalizeNonRun('failed', `Failed to execute Codex CLI: ${spawnSyncErr.message}`);
        return;
      }

      job.handle = handle;
      job.cancelFn = handle.cancel;
      job.pid = handle.pid;
      job.lean_info = handle.leanInfo || null;

      await handle.promise
        .then(async (res) => {
          const endedAt = new Date().toISOString();
          const durationMs = Date.parse(endedAt) - Date.parse(startIso);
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

          const provisionalPayloadBytes = Buffer.byteLength(
            JSON.stringify({
              handback: res.handback,
              host_facts: hostFacts,
              execution_audit: executionAudit,
            }),
            'utf8',
          );

          let lastUsage = null;
          if (backendName === 'exec' && job.thread_id) {
            const activeCodexHome = job.lean_info?.lean_codex_home || job.lean_info?.source_codex_home || null;
            lastUsage = readSessionLastTokenUsage(activeCodexHome, job.thread_id);
          }

          const contextMetrics = evaluateContextPressure({
            usage: executionAudit.usage,
            lastUsage,
            backend: backendName,
            toolCallCount: executionAudit.tool_call_count ?? executionAudit.command_count ?? 0,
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
              started_at: startIso,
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

          this._notifyUi(0);
          resolveDone(job);
        })
        .catch((err) => {
          const endedAt = new Date().toISOString();
          const durationMs = Date.parse(endedAt) - Date.parse(startIso);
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
              started_at: startIso,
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

          this._notifyUi(0);
          resolveDone(job);
        });
    };

    const isWriteJob = (sandbox || this.config.defaultSandbox) !== 'read-only';
    this.scheduler.enqueue({
      jobId,
      isWrite: isWriteJob,
      batchId,
      checkDependencies,
      startCallback,
      skipCallback: (reason) => finalizeNonRun('skipped', reason),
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
    const { cwd: baseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      preferParentWorktree: false,
    });

    const repoInfo = await inspectRepo(baseCwd);
    const roleCfg = resolveRoleConfig(params.role, params, this.config, {
      isParallelWriteBatch: false,
      isGitRepo: repoInfo.is_git_repo,
    });

    const sandbox = roleCfg.sandbox;
    const isWrite = sandbox !== 'read-only';
    this._assertConcurrency({ allowQueue: params.allow_queue !== false, isWrite });

    const workspaceMode = roleCfg.workspace_mode;
    let execCwd = baseCwd;
    let worktreeInfo = null;
    const jobId = makeJobId();

    if (workspaceMode === 'worktree') {
      if (!repoInfo.is_git_repo) {
        throw new Error(`workspace_mode="worktree" requires a Git repository, but ${baseCwd} is not a git repo.`);
      }
      worktreeInfo = await createWorktree({
        repoRoot: repoInfo.repo_root,
        stateDir: this.config.stateDir,
        jobId,
        baseRef: params.base_ref || 'HEAD',
        baseMode: params.base_mode || 'head',
      });
      execCwd = worktreeInfo.worktree_path;
    }

    const promptText = buildOrchestratorPrompt({
      ...params,
      role: roleCfg.role,
      worker_name: params.worker_name || null,
      batch_id: params.batch_id || null,
      owned_paths: roleCfg.owned_paths,
      readonly_paths: roleCfg.readonly_paths,
      cwd: execCwd,
      workspace_mode: workspaceMode,
    });

    const addDirs = Array.isArray(params.add_dirs) ? params.add_dirs : [];
    const model = roleCfg.model;
    const provider = roleCfg.provider;
    const leanMode = params.lean_mode ?? this.config.defaultLeanMode;
    const { name: backendName, impl: backendImpl } = this._selectBackend(params.backend);
    const skipGitCheck = params.skip_git_repo_check ?? !repoInfo.is_git_repo;
    const internalMultiAgent = params.internal_multi_agent || this.config.defaultInternalMultiAgent || 'off';

    return this._launchJob({
      jobId,
      action: 'run',
      goal: params.goal,
      baseCwd,
      execCwd,
      workspaceMode,
      worktreeInfo,
      repoInfo,
      hostRoot,
      cwdMismatchWarning,
      ownedPaths: roleCfg.owned_paths,
      readonlyPaths: roleCfg.readonly_paths,
      parentJobId: null,
      batchId: params.batch_id || null,
      role: roleCfg.role,
      workerName: params.worker_name || null,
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
      addDirs,
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startRun(
          {
            cwd: execCwd,
            promptText,
            schemaPath: this.config.handbackSchemaPath,
            lastMessagePath: runCtx.files.lastMessagePath,
            sandbox,
            addDirs,
            approveForMe: params.approve_for_me ?? true,
            skipGitRepoCheck: skipGitCheck,
            model,
            provider,
            profile: params.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: roleCfg.reasoning_effort,
            reasoningSummary: params.reasoning_summary ?? this.config.defaultReasoningSummary,
            showRawReasoning: params.show_raw_reasoning ?? this.config.showRawReasoning,
            internalMultiAgent,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchContinue(params) {
    const { thread_id } = params;
    if (!thread_id) throw new Error('thread_id is required for codex_continue');

    const parent = this._findParentByThreadId(thread_id);
    const continueSandbox = params.sandbox || parent?.latestMeta?.sandbox || this.config.defaultSandbox;
    this._assertConcurrency({ allowQueue: params.allow_queue !== false, isWrite: continueSandbox !== 'read-only' });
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

    const role = parent?.latestMeta?.role || 'worker';
    const workerName = parent?.latestMeta?.worker_name || null;
    const batchId = parent?.latestMeta?.batch_id || null;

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
      ownedPaths: Array.isArray(params.owned_paths)
        ? params.owned_paths
        : Array.isArray(parent?.latestMeta?.owned_paths)
          ? parent.latestMeta.owned_paths
          : null,
      readonlyPaths: params.readonly_paths || parent?.latestMeta?.readonly_paths || [],
      parentJobId: parent?.latestMeta?.job_id || null,
      batchId,
      role,
      workerName,
      turnNumber: (parent?.turnCount || 1) + 1,
      priorRuns: parent?.priorRuns || [],
      initialThreadId: thread_id,
      promptText,
      model: model === 'default' ? undefined : model,
      provider,
      profile: params.profile || parent?.latestMeta?.profile,
      leanMode,
      backendName,
      sandbox: continueSandbox,
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startContinue(
          {
            cwd: execCwd,
            threadId: thread_id,
            promptText,
            schemaPath: this.config.handbackSchemaPath,
            lastMessagePath: runCtx.files.lastMessagePath,
            sandbox: continueSandbox,
            skipGitRepoCheck: skipGitCheck,
            model: model === 'default' ? undefined : model,
            provider,
            profile: params.profile || parent?.latestMeta?.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: params.reasoning_effort,
            reasoningSummary: params.reasoning_summary ?? this.config.defaultReasoningSummary,
            showRawReasoning: params.show_raw_reasoning ?? this.config.showRawReasoning,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchFork(params) {
    const { thread_id } = params;
    if (!thread_id) throw new Error('thread_id is required for codex_fork');

    const parent = this._findParentByThreadId(thread_id);
    const forkSandbox = params.sandbox || parent?.latestMeta?.sandbox || this.config.defaultSandbox;
    this._assertConcurrency({ allowQueue: params.allow_queue !== false, isWrite: forkSandbox !== 'read-only' });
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
      ownedPaths: Array.isArray(params.owned_paths) ? params.owned_paths : null,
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
      sandbox: forkSandbox,
      waitSeconds: params.wait_seconds,
      startFn: (runCtx, callbacks) =>
        backendImpl.startFork(
          {
            cwd: execCwd,
            threadId: thread_id,
            promptText,
            schemaPath: this.config.handbackSchemaPath,
            lastMessagePath: runCtx.files.lastMessagePath,
            sandbox: forkSandbox,
            skipGitRepoCheck: skipGitCheck,
            model: model === 'default' ? undefined : model,
            provider,
            profile: params.profile || parent?.latestMeta?.profile,
            leanMode,
            stateDir: this.config.stateDir,
            reasoningEffort: params.reasoning_effort,
            reasoningSummary: params.reasoning_summary ?? this.config.defaultReasoningSummary,
            showRawReasoning: params.show_raw_reasoning ?? this.config.showRawReasoning,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchReview(params) {
    this._assertConcurrency({ allowQueue: params.allow_queue !== false, isWrite: false });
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
      role: 'reviewer',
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
            reasoningSummary: params.reasoning_summary ?? this.config.defaultReasoningSummary,
            showRawReasoning: params.show_raw_reasoning ?? this.config.showRawReasoning,
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  _buildCompactJobDigest(report) {
    if (!report) return report;
    if (report.status === 'running' || report.status === 'queued') {
      return {
        job_id: report.job_id,
        worker_name: report.worker_name || null,
        role: report.role || 'worker',
        status: report.status,
        workspace_mode: report.workspace_mode,
        elapsed_ms: report.elapsed_ms,
        live_progress: report.live_progress || null,
      };
    }
    return {
      job_id: report.job_id,
      worker_name: report.worker_name || null,
      role: report.role || 'worker',
      thread_id: report.thread_id || null,
      status: report.status,
      workspace_mode: report.workspace_mode,
      duration_ms: report.duration_ms ?? null,
      queue_wait_ms: report.queue_wait_ms ?? 0,
      handback: report.handback || null,
      host_facts: report.host_facts
        ? {
            changed_files: report.host_facts.changed_files || [],
            diff_stat: report.host_facts.diff_stat || '',
            out_of_scope_edits: report.host_facts.out_of_scope_edits || [],
          }
        : null,
      context_metrics: report.context_metrics
        ? {
            pressure_level: report.context_metrics.pressure_level,
            recommendation: report.context_metrics.recommendation,
            turn_tokens: report.context_metrics.turn_tokens || null,
          }
        : null,
      trace_md: report.artifacts?.trace_md || null,
    };
  }

  _computeBatchCounts(reports = []) {
    const counts = { total: reports.length, completed: 0, running: 0, queued: 0, failed: 0, cancelled: 0, skipped: 0 };
    for (const r of reports) {
      if (r.status === 'completed') counts.completed += 1;
      else if (r.status === 'running') counts.running += 1;
      else if (r.status === 'queued') counts.queued += 1;
      else if (r.status === 'cancelled') counts.cancelled += 1;
      else if (r.status === 'skipped') counts.skipped += 1;
      else if (r.status === 'failed') counts.failed += 1;
    }
    let status = 'completed';
    if (counts.running > 0 || counts.queued > 0) status = 'running';
    else if (counts.cancelled === counts.total && counts.total > 0) status = 'cancelled';
    else if (counts.failed > 0 && counts.completed > 0) status = 'partial_failed';
    else if (counts.failed > 0 || counts.skipped > 0) status = 'failed';
    return { counts, status };
  }

  _validateBatchDag(tasks) {
    const idToTask = new Map();
    for (const t of tasks) {
      if (idToTask.has(t.id)) {
        throw new Error(`Duplicate task id/worker_name in codex_batch: "${t.id}"`);
      }
      idToTask.set(t.id, t);
    }
    for (const t of tasks) {
      for (const dep of t.depends_on) {
        if (!idToTask.has(dep)) {
          throw new Error(`Task "${t.id}" depends_on unknown task "${dep}"`);
        }
        if (dep === t.id) {
          throw new Error(`Task "${t.id}" cannot depend on itself`);
        }
      }
    }
    const visiting = new Set();
    const visited = new Set();
    const visit = (id) => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new Error(`Cyclic depends_on detected involving task "${id}"`);
      }
      visiting.add(id);
      const task = idToTask.get(id);
      for (const dep of task.depends_on) {
        visit(dep);
      }
      visiting.delete(id);
      visited.add(id);
    };
    for (const t of tasks) {
      visit(t.id);
    }

    // Build reachability (ancestor map) to detect whether two tasks are ordered
    const ancestors = new Map();
    const getAncestors = (id) => {
      if (ancestors.has(id)) return ancestors.get(id);
      const set = new Set();
      const task = idToTask.get(id);
      for (const dep of task.depends_on) {
        set.add(dep);
        for (const anc of getAncestors(dep)) set.add(anc);
      }
      ancestors.set(id, set);
      return set;
    };
    for (const t of tasks) getAncestors(t.id);
    return {
      idToTask,
      areOrdered: (aId, bId) => Boolean(ancestors.get(aId)?.has(bId) || ancestors.get(bId)?.has(aId)),
    };
  }

  async dispatchBatch(params = {}) {
    const rawTasks = params.tasks;
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw new Error('codex_batch requires a non-empty tasks array (1..16 tasks).');
    }
    if (rawTasks.length > 16) {
      throw new Error(`codex_batch supports at most 16 tasks per batch (got ${rawTasks.length}).`);
    }
    if (!this.scheduler.canAccept(rawTasks.length)) {
      const stats = this.scheduler.getStats();
      throw new Error(
        `Queue capacity (${stats.max_queue_size}) insufficient for batch of ${rawTasks.length} tasks (active=${stats.active_total}, queued=${stats.queued_count}).`,
      );
    }

    const { cwd: batchBaseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      preferParentWorktree: false,
    });
    const batchRepoInfo = await inspectRepo(batchBaseCwd);

    const normalizedTasks = rawTasks.map((t, idx) => ({
      ...t,
      id: String(t.id || t.worker_name || `worker_${idx + 1}`).trim(),
      worker_name: String(t.worker_name || t.id || `worker_${idx + 1}`).trim(),
      depends_on: Array.isArray(t.depends_on) ? t.depends_on.map((d) => String(d).trim()).filter(Boolean) : [],
    }));

    let dag = this._validateBatchDag(normalizedTasks);

    // Count preliminary write-capable tasks to determine parallel write batch isolation
    const prelimWriteCount = normalizedTasks.filter((t) => {
      const roleCfg = resolveRoleConfig(t.role, t, this.config, { isParallelWriteBatch: false, isGitRepo: batchRepoInfo.is_git_repo });
      return roleCfg.sandbox !== 'read-only';
    }).length;
    const isParallelWriteBatch = prelimWriteCount >= 2;

    const resolvedTasks = normalizedTasks.map((t) => {
      const roleCfg = resolveRoleConfig(t.role, t, this.config, {
        isParallelWriteBatch,
        isGitRepo: batchRepoInfo.is_git_repo,
      });
      return {
        ...t,
        roleCfg,
      };
    });

    const overlapPolicy = params.overlap_policy || 'reject';
    let overlaps = detectOwnedPathOverlaps(
      resolvedTasks.map((t) => ({ id: t.id, sandbox: t.roleCfg.sandbox, owned_paths: t.roleCfg.owned_paths })),
      { areOrdered: dag.areOrdered },
    );

    if (overlaps.length > 0 && overlapPolicy === 'reject') {
      const summary = overlaps
        .map((o) => `${o.taskA} ("${o.patternA}") <-> ${o.taskB} ("${o.patternB}")`)
        .join('; ');
      throw new Error(
        `Concurrent write tasks have overlapping owned_paths: ${summary}. Provide disjoint owned_paths, chain them via depends_on, or pass overlap_policy="serialize".`,
      );
    }

    if (overlaps.length > 0 && overlapPolicy === 'serialize') {
      const byId = new Map(resolvedTasks.map((t) => [t.id, t]));
      for (const ov of overlaps) {
        const idxA = resolvedTasks.findIndex((t) => t.id === ov.taskA);
        const idxB = resolvedTasks.findIndex((t) => t.id === ov.taskB);
        const earlier = idxA < idxB ? ov.taskA : ov.taskB;
        const later = idxA < idxB ? ov.taskB : ov.taskA;
        const laterTask = byId.get(later);
        if (laterTask && !laterTask.depends_on.includes(earlier)) {
          laterTask.depends_on.push(earlier);
        }
      }
      dag = this._validateBatchDag(resolvedTasks);
      overlaps = [];
    }

    const autoIsolateReadonly = params.auto_isolate_readonly !== false;
    if (autoIsolateReadonly) {
      for (const t of resolvedTasks) {
        if (t.roleCfg.sandbox === 'read-only') continue;
        const siblingOwned = [];
        for (const other of resolvedTasks) {
          if (other.id === t.id) continue;
          if (other.roleCfg.sandbox === 'read-only') continue;
          if (dag.areOrdered(t.id, other.id)) continue;
          if (Array.isArray(other.roleCfg.owned_paths) && other.roleCfg.owned_paths.length > 0) {
            for (const p of other.roleCfg.owned_paths) {
              if (!siblingOwned.includes(p)) siblingOwned.push(p);
              if (!t.roleCfg.readonly_paths.includes(p)) t.roleCfg.readonly_paths.push(p);
            }
          }
        }
        t.siblingOwnedPaths = siblingOwned;
      }
    }

    // Pre-sync lean-codex-home once before launching batch
    const anyLean = resolvedTasks.some((t) => (t.lean_mode ?? this.config.defaultLeanMode) !== false);
    if (anyLean && this.config.stateDir) {
      try {
        const sourceHome = detectSourceCodexHome(null);
        const leanHome = path.join(this.config.stateDir, 'lean-codex-home');
        if (fs.existsSync(sourceHome)) {
          syncLeanCodexHome({ sourceCodexHome: sourceHome, leanCodexHome: leanHome });
        }
      } catch {
        // ignore pre-sync errors; backend handles fallback
      }
    }

    const batchId = makeBatchId();
    const batchTitle = params.title || `Batch (${resolvedTasks.length} workers)`;
    const createdAt = new Date().toISOString();

    const taskJobMap = new Map();
    const taskPreJobs = resolvedTasks.map((t) => ({
      ...t,
      jobId: makeJobId(),
    }));
    for (const t of taskPreJobs) {
      taskJobMap.set(t.id, t.jobId);
    }

    const batchMeta = {
      batch_id: batchId,
      title: batchTitle,
      cwd: batchBaseCwd,
      created_at: createdAt,
      workers: taskPreJobs.map((t) => ({
        id: t.id,
        job_id: t.jobId,
        worker_name: t.worker_name,
        role: t.roleCfg.role,
        workspace_mode: t.roleCfg.workspace_mode,
        depends_on: t.depends_on,
        status: 'queued',
      })),
    };
    this.batches.set(batchId, batchMeta);
    this.traceStore.saveBatchMeta(batchMeta);

    const launchPromises = [];
    for (const t of taskPreJobs) {
      const taskCwdRes = t.cwd
        ? await this._resolveTargetCwd({ requestedCwd: t.cwd, preferParentWorktree: false })
        : { cwd: batchBaseCwd, hostRoot, cwdMismatchWarning };
      const taskBaseCwd = taskCwdRes.cwd;
      const taskRepoInfo = taskBaseCwd === batchBaseCwd ? batchRepoInfo : await inspectRepo(taskBaseCwd);
      const workspaceMode = t.roleCfg.workspace_mode;

      if (workspaceMode === 'worktree' && !taskRepoInfo.is_git_repo) {
        throw new Error(`Task "${t.id}" requires workspace_mode="worktree" in a Git repo, but ${taskBaseCwd} is not a git repo.`);
      }

      const leanMode = t.lean_mode ?? this.config.defaultLeanMode;
      const { name: backendName, impl: backendImpl } = this._selectBackend(t.backend || params.backend);
      const skipGitCheck = t.skip_git_repo_check ?? !taskRepoInfo.is_git_repo;
      const addDirs = Array.isArray(t.add_dirs) ? t.add_dirs : [];
      const internalMultiAgent =
        t.internal_multi_agent || (resolvedTasks.length >= 2 ? 'off' : this.config.defaultInternalMultiAgent);

      const prepareWorktreeFn =
        workspaceMode === 'worktree'
          ? () =>
              createWorktree({
                repoRoot: taskRepoInfo.repo_root,
                stateDir: this.config.stateDir,
                jobId: t.jobId,
                baseRef: t.base_ref || 'HEAD',
                baseMode: t.base_mode || 'head',
              })
          : null;

      const buildPromptForTask = ({ execCwd }) => {
        const upstreamHandbacks = t.depends_on.map((depId) => {
          const depJobId = taskJobMap.get(depId);
          const depJob = this.jobs.get(depJobId);
          return {
            id: depId,
            worker_name: depJob?.worker_name || depId,
            role: depJob?.role || 'worker',
            status: depJob?.handback?.status || depJob?.status || 'completed',
            summary: depJob?.handback?.summary || '',
            files_changed: depJob?.handback?.files_changed || depJob?.host_facts?.changed_files || [],
            pitfalls_discovered: depJob?.handback?.pitfalls_discovered || [],
          };
        });

        return buildOrchestratorPrompt({
          ...t,
          role: t.roleCfg.role,
          worker_name: t.worker_name,
          batch_id: batchId,
          batch_title: batchTitle,
          owned_paths: t.roleCfg.owned_paths,
          readonly_paths: t.roleCfg.readonly_paths,
          sibling_owned_paths: t.siblingOwnedPaths || [],
          upstream_handbacks: upstreamHandbacks,
          cwd: execCwd,
          workspace_mode: workspaceMode,
        });
      };

      const checkDependencies = () => {
        if (!t.depends_on || t.depends_on.length === 0) return 'ready';
        for (const depId of t.depends_on) {
          const depJobId = taskJobMap.get(depId);
          const depJob = this.jobs.get(depJobId);
          if (!depJob || !isTerminalStatus(depJob.status)) {
            return 'waiting';
          }
          if (
            depJob.status === 'failed' ||
            depJob.status === 'cancelled' ||
            depJob.status === 'skipped' ||
            depJob.handback?.status === 'failed' ||
            depJob.handback?.status === 'replan_required'
          ) {
            return {
              status: 'failed',
              reason: `Skipped because upstream task "${depId}" (${depJobId}) ended with status=${depJob.status} / handback=${depJob.handback?.status || 'none'}.`,
            };
          }
        }
        return 'ready';
      };

      const initialPromptText = t.depends_on.length === 0 ? buildPromptForTask({ execCwd: taskBaseCwd }) : '';

      launchPromises.push(
        this._launchJob({
          jobId: t.jobId,
          action: 'run',
          goal: t.goal,
          baseCwd: taskBaseCwd,
          execCwd: taskBaseCwd,
          workspaceMode,
          worktreeInfo: null,
          prepareWorktreeFn,
          repoInfo: taskRepoInfo,
          hostRoot: taskCwdRes.hostRoot,
          cwdMismatchWarning: taskCwdRes.cwdMismatchWarning,
          ownedPaths: t.roleCfg.owned_paths,
          readonlyPaths: t.roleCfg.readonly_paths,
          parentJobId: null,
          batchId,
          batchTitle,
          role: t.roleCfg.role,
          workerName: t.worker_name,
          dependsOn: t.depends_on,
          checkDependencies,
          buildPromptLate: buildPromptForTask,
          turnNumber: 1,
          priorRuns: [],
          initialThreadId: null,
          promptText: initialPromptText,
          model: t.roleCfg.model,
          provider: t.roleCfg.provider,
          profile: t.profile,
          leanMode,
          backendName,
          sandbox: t.roleCfg.sandbox,
          addDirs,
          waitSeconds: 0,
          startFn: (runCtx, callbacks, runtimeCtx) =>
            backendImpl.startRun(
              {
                cwd: runtimeCtx.execCwd,
                promptText: runtimeCtx.promptText,
                schemaPath: this.config.handbackSchemaPath,
                lastMessagePath: runCtx.files.lastMessagePath,
                sandbox: t.roleCfg.sandbox,
                addDirs,
                approveForMe: t.approve_for_me ?? true,
                skipGitRepoCheck: skipGitCheck,
                model: t.roleCfg.model,
                provider: t.roleCfg.provider,
                profile: t.profile,
                leanMode,
                stateDir: this.config.stateDir,
                reasoningEffort: t.roleCfg.reasoning_effort,
                reasoningSummary: t.reasoning_summary ?? this.config.defaultReasoningSummary,
                showRawReasoning: t.show_raw_reasoning ?? this.config.showRawReasoning,
                internalMultiAgent,
                skipLeanSync: true,
                extraConfig: t.extra_config,
              },
              callbacks,
            ),
        }),
      );
    }

    await Promise.all(launchPromises);

    if (params.fail_fast === true) {
      let triggeredFailFast = false;
      for (const t of taskPreJobs) {
        const job = this.jobs.get(t.jobId);
        if (!job) continue;
        void job.donePromise.then(() => {
          if (triggeredFailFast) return;
          if (job.status === 'failed' || job.handback?.status === 'failed') {
            triggeredFailFast = true;
            void this.manageJob({ action: 'cancel', batch_id: batchId });
          }
        });
      }
    }

    const waitMode = params.wait_mode || 'all';
    const timeoutSeconds = params.timeout_seconds ?? this.config.defaultWaitSeconds;
    const jobIds = taskPreJobs.map((t) => t.jobId);

    if (waitMode !== 'none' && timeoutSeconds > 0) {
      await this.waitForJobs({ batch_id: batchId, mode: waitMode, timeout_seconds: timeoutSeconds });
    }

    const reports = jobIds.map((id) => this._formatJobReport(this.jobs.get(id)));
    const { counts, status } = this._computeBatchCounts(reports);
    const stillRunning = reports.filter((r) => !isTerminalStatus(r.status)).map((r) => r.job_id);
    const hasWorktreeChanges = reports.some(
      (r) => r.workspace_mode === 'worktree' && r.status === 'completed' && (r.host_facts?.changed_files?.length || 0) > 0,
    );

    let recommendedNextAction = 'Review worker summaries and deliver final answer.';
    if (stillRunning.length > 0) {
      recommendedNextAction = `Call codex_wait(batch_id="${batchId}", mode="all") to wait for ${stillRunning.length} remaining worker(s).`;
    } else if (hasWorktreeChanges) {
      recommendedNextAction = `Call codex_integrate(batch_id="${batchId}", action="apply_and_cleanup") to verify conflicts, apply patches, and clean up worktrees.`;
    }

    const compactOutput = params.compact_output !== false;
    return {
      batch_id: batchId,
      title: batchTitle,
      status,
      all_done: stillRunning.length === 0,
      counts,
      still_running: stillRunning,
      scheduler: this.scheduler.getStats(),
      ...(overlaps.length > 0 ? { overlap_warnings: overlaps } : {}),
      recommended_next_action: recommendedNextAction,
      jobs: compactOutput ? reports.map((r) => this._buildCompactJobDigest(r)) : reports,
    };
  }

  async integrateBatch({
    batch_id = null,
    job_ids = null,
    action = 'apply_and_cleanup',
    three_way = false,
    allow_out_of_scope = false,
    rollback_on_error = true,
  } = {}) {
    let targetIds = [];
    if (Array.isArray(job_ids) && job_ids.length > 0) {
      targetIds = job_ids;
    } else if (batch_id) {
      const batch = this.batches.get(batch_id) || this.traceStore.getBatchMeta(batch_id);
      if (!batch) throw new Error(`Unknown batch_id: ${batch_id}`);
      targetIds = (batch.workers || []).map((w) => w.job_id);
    } else {
      throw new Error('codex_integrate requires batch_id or job_ids');
    }

    const resolvedJobs = [];
    for (const id of targetIds) {
      const mem = this.jobs.get(id);
      const meta = mem ? mem.runCtx.meta : this.traceStore.getRunMeta(id);
      if (!meta) throw new Error(`Unknown job_id: ${id}`);
      const status = mem ? mem.status : meta.status;
      if (!isTerminalStatus(status)) {
        throw new Error(`Job ${id} is still ${status}; wait or cancel before integrating.`);
      }
      if (meta.workspace_mode === 'worktree') {
        let hostFacts = mem?.host_facts || null;
        if (!hostFacts && meta.artifacts?.handback_json && fs.existsSync(meta.artifacts.handback_json)) {
          try {
            hostFacts = JSON.parse(fs.readFileSync(meta.artifacts.handback_json, 'utf8')).host_facts;
          } catch {
            hostFacts = null;
          }
        }
        resolvedJobs.push({
          job_id: id,
          worker_name: mem?.worker_name || meta.worker_name || null,
          repo_root: meta.repo_root || meta.base_cwd,
          worktree_path: meta.worktree_path,
          branch_name: meta.branch_name,
          patchPath: meta.artifacts?.changes_patch,
          host_facts: hostFacts,
        });
      }
    }

    if (resolvedJobs.length === 0) {
      return {
        ok: true,
        batch_id,
        action,
        message: 'No worktree jobs found in target.',
        applied_jobs: [],
        cleaned_jobs: [],
      };
    }

    const repoRoot = resolvedJobs[0].repo_root;

    if (action === 'cleanup') {
      const cleanedJobs = [];
      const cleanupErrors = [];
      for (const j of resolvedJobs) {
        const res = await cleanupWorktree({
          repoRoot: j.repo_root || repoRoot,
          worktreePath: j.worktree_path,
          branchName: j.branch_name,
        });
        if (res.cleaned) cleanedJobs.push(j.job_id);
        else cleanupErrors.push({ job_id: j.job_id, errors: res.errors });
      }
      return {
        ok: cleanupErrors.length === 0,
        batch_id,
        action,
        cleaned_jobs: cleanedJobs,
        cleanup_errors: cleanupErrors,
      };
    }

    const conflictReport = checkBatchPatchConflicts(resolvedJobs);
    if (conflictReport.file_conflicts.length > 0) {
      return {
        ok: false,
        batch_id,
        action,
        ...conflictReport,
        error: `Cross-worker file conflicts detected on ${conflictReport.file_conflicts.map((c) => c.path).join(', ')}.`,
      };
    }
    if (!allow_out_of_scope && conflictReport.out_of_scope_jobs.length > 0) {
      return {
        ok: false,
        batch_id,
        action,
        ...conflictReport,
        error: `Out-of-scope edits detected in ${conflictReport.out_of_scope_jobs.map((j) => j.job_id).join(', ')}. Inspect diffs or pass allow_out_of_scope=true.`,
      };
    }

    if (action === 'check') {
      const dryRunRes = await dryRunBatchWorktreePatches({ repoRoot, jobs: resolvedJobs });
      return {
        ok: conflictReport.ok && dryRunRes.ok,
        batch_id,
        action,
        ...conflictReport,
        checked_jobs: resolvedJobs.map((j) => j.job_id),
        ...(dryRunRes.error ? { error: dryRunRes.error, failed_job_id: dryRunRes.failed_job_id } : {}),
      };
    }

    const applyRes = await applyBatchWorktreePatches({
      repoRoot,
      jobs: resolvedJobs,
      threeWay: three_way,
      rollbackOnError: rollback_on_error,
    });

    if (!applyRes.applied) {
      return {
        ok: false,
        batch_id,
        action,
        ...conflictReport,
        ...applyRes,
      };
    }

    const cleanedJobs = [];
    const cleanupErrors = [];
    if (action === 'apply_and_cleanup') {
      for (const j of resolvedJobs) {
        const res = await cleanupWorktree({
          repoRoot: j.repo_root || repoRoot,
          worktreePath: j.worktree_path,
          branchName: j.branch_name,
        });
        if (res.cleaned) cleanedJobs.push(j.job_id);
        else cleanupErrors.push({ job_id: j.job_id, errors: res.errors });
      }
    }

    return {
      ok: true,
      batch_id,
      action,
      repo_root: repoRoot,
      ...conflictReport,
      ...applyRes,
      ...(action === 'apply_and_cleanup' ? { cleaned_jobs: cleanedJobs, cleanup_errors: cleanupErrors } : {}),
    };
  }

  async waitForJobs({ job_ids, batch_id = null, mode = 'all', timeout_seconds = 250 } = {}) {
    let targetJobIds = Array.isArray(job_ids) ? job_ids : [];
    if (batch_id) {
      const batch = this.batches.get(batch_id) || this.traceStore.getBatchMeta(batch_id);
      if (!batch) throw new Error(`Unknown batch_id: ${batch_id}`);
      const batchJobIds = (batch.workers || []).map((w) => w.job_id);
      targetJobIds = targetJobIds.length > 0 ? targetJobIds : batchJobIds;
    }
    if (!Array.isArray(targetJobIds) || targetJobIds.length === 0) {
      throw new Error('job_ids array or batch_id is required');
    }

    const targets = targetJobIds.map((id) => {
      const mem = this.jobs.get(id);
      if (mem) return { id, mem };
      const disk = this.traceStore.getRunMeta(id);
      if (disk) return { id, disk };
      throw new Error(`Unknown job_id: ${id}`);
    });

    const activePromises = targets
      .filter((t) => t.mem && !isTerminalStatus(t.mem.status))
      .map((t) => t.mem.donePromise);

    if (activePromises.length > 0 && timeout_seconds > 0) {
      const waitRace = mode === 'any' ? Promise.race(activePromises) : Promise.all(activePromises);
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

    const stillRunning = results.filter((r) => !isTerminalStatus(r.status)).map((r) => r.job_id);
    const { counts } = this._computeBatchCounts(results);
    return {
      ...(batch_id ? { batch_id } : {}),
      mode,
      all_done: stillRunning.length === 0,
      still_running: stillRunning,
      counts,
      jobs: results,
    };
  }

  getStatus({ job_id, batch_id = null, include_recent_events = 10 } = {}) {
    if (batch_id) {
      const batch = this.batches.get(batch_id) || this.traceStore.getBatchMeta(batch_id);
      if (!batch) throw new Error(`Unknown batch_id: ${batch_id}`);
      const reports = (batch.workers || []).map((w) => {
        const mem = this.jobs.get(w.job_id);
        return mem ? this._formatJobReport(mem) : (this.traceStore.getRunMeta(w.job_id) || w);
      });
      const { counts, status } = this._computeBatchCounts(reports);
      return {
        batch_id,
        title: batch.title,
        status,
        counts,
        scheduler: this.scheduler.getStats(),
        jobs: reports,
      };
    }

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
    const queued = [];
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        active.push(this._formatJobReport(job));
      } else if (job.status === 'queued') {
        queued.push(this._formatJobReport(job));
      }
    }
    const recentHistory = this.traceStore.listHistory({ limit: 15 });
    const stats = this.scheduler.getStats();
    const activeBatches = this.traceStore.listBatchSummaries(this.jobs, { limit: 10 }).filter((b) => b.status === 'running');
    return {
      active_count: active.length,
      queued_count: queued.length,
      active_write_count: stats.active_write,
      max_concurrency: this.config.maxConcurrency,
      max_write_concurrency: this.config.maxWriteConcurrency,
      scheduler: stats,
      active_batches: activeBatches,
      active_jobs: active,
      queued_jobs: queued,
      recent_history: recentHistory,
    };
  }

  async manageJob({ action, job_id, batch_id = null, message, max_chars = 20000 } = {}) {
    if (batch_id) {
      if (action === 'cleanup') {
        return this.integrateBatch({ batch_id, action: 'cleanup' });
      }
      if (action === 'cancel') {
        const batch = this.batches.get(batch_id) || this.traceStore.getBatchMeta(batch_id);
        if (!batch) throw new Error(`Unknown batch_id: ${batch_id}`);
        const cancelledJobs = [];
        for (const w of batch.workers || []) {
          const mem = this.jobs.get(w.job_id);
          if (mem && !isTerminalStatus(mem.status)) {
            await this.manageJob({ action: 'cancel', job_id: w.job_id });
            cancelledJobs.push(w.job_id);
          }
        }
        return { batch_id, action, cancelled_jobs: cancelledJobs };
      }
      throw new Error(`Batch manage supports action="cancel" or "cleanup" (got "${action}").`);
    }

    if (!job_id) throw new Error('job_id or batch_id is required');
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
      if (mem && mem.status === 'queued') {
        this.scheduler.removeQueued(job_id);
        mem._finalizeQueuedCancel?.('Cancelled while queued.');
        return { job_id, action, status: mem.status };
      }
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

  openInspector({ job_id = null, thread_id = null } = {}) {
    const threads = this.traceStore.listThreadSummaries(this.jobs, { limit: 40 });
    const batches = this.traceStore.listBatchSummaries(this.jobs, { limit: 30 });
    const conversation = this.traceStore.getConversationView({
      job_id,
      thread_id,
      view_mode: 'thread',
      activeJobsMap: this.jobs,
      maxItemChars: 8000,
    });
    const activeCount = this._activeCount();
    const queuedCount = this._queuedCount();
    const summary = {
      opened: true,
      active_count: activeCount,
      queued_count: queuedCount,
      selected_job_id: conversation.job_id || null,
      selected_thread_id: conversation.thread_id || null,
      total_threads: threads.length,
      total_batches: batches.length,
    };
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(summary) }],
      structuredContent: {
        server_rev: this._uiRev,
        active_count: activeCount,
        queued_count: queuedCount,
        selected_job_id: conversation.job_id || null,
        selected_thread_id: conversation.thread_id || null,
        threads,
        batches,
        conversation,
      },
    };
  }

  uiListThreads({ limit = 60 } = {}) {
    const threads = this.traceStore.listThreadSummaries(this.jobs, { limit });
    const batches = this.traceStore.listBatchSummaries(this.jobs, { limit: 30 });
    const payload = {
      server_rev: this._uiRev,
      active_count: this._activeCount(),
      queued_count: this._queuedCount(),
      threads,
      batches,
    };
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  async uiPollStream({
    job_id = null,
    thread_id = null,
    view_mode = 'thread',
    since_rev = 0,
    wait_ms = 2500,
    include_threads = true,
  } = {}) {
    const clampedWaitMs = Math.min(5000, Math.max(0, Number(wait_ms) || 0));
    if (since_rev > 0 && since_rev === this._uiRev && clampedWaitMs > 0) {
      let waiterResolve = null;
      let timer = null;
      try {
        await new Promise((resolve) => {
          waiterResolve = resolve;
          this._uiWaiters.add(waiterResolve);
          timer = setTimeout(resolve, clampedWaitMs);
          timer.unref();
        });
      } finally {
        if (timer) clearTimeout(timer);
        if (waiterResolve) this._uiWaiters.delete(waiterResolve);
      }
    }

    if (since_rev > 0 && since_rev === this._uiRev) {
      const unchanged = {
        server_rev: this._uiRev,
        changed: false,
        active_count: this._activeCount(),
        queued_count: this._queuedCount(),
      };
      return {
        __mcpToolResult: true,
        content: [{ type: 'text', text: JSON.stringify(unchanged) }],
        structuredContent: unchanged,
      };
    }

    const threads = include_threads ? this.traceStore.listThreadSummaries(this.jobs, { limit: 60 }) : undefined;
    const batches = include_threads ? this.traceStore.listBatchSummaries(this.jobs, { limit: 30 }) : undefined;
    const conversation = this.traceStore.getConversationView({
      job_id,
      thread_id,
      view_mode,
      activeJobsMap: this.jobs,
      maxItemChars: 16000,
    });
    const payload = {
      server_rev: this._uiRev,
      changed: true,
      active_count: this._activeCount(),
      queued_count: this._queuedCount(),
      ...(threads !== undefined ? { threads } : {}),
      ...(batches !== undefined ? { batches } : {}),
      conversation,
    };
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  uiGetDetail({ job_id, kind = 'event', seq, raw_line, max_chars = 200000 } = {}) {
    const payload = this.traceStore.getDetailPayload(
      job_id,
      { kind, seq, raw_line, maxChars: max_chars },
      this.jobs,
    );
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  async uiControl({ action, job_id, batch_id = null, message } = {}) {
    if (action === 'cancel_batch') {
      const res = await this.manageJob({ action: 'cancel', batch_id });
      this._notifyUi(0);
      return {
        __mcpToolResult: true,
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res,
      };
    }
    const allowed = new Set(['steer', 'interrupt', 'cancel', 'compact']);
    if (!allowed.has(action)) {
      throw new Error(`Unsupported UI control action: ${action}`);
    }
    const res = await this.manageJob({ action, job_id, message });
    this._notifyUi(0);
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  }
}
