import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig } from './config.mjs';
import { evaluateContextPressure, readSessionLastTokenUsage } from './context-guard.mjs';
import { buildExecutionAudit, classifyErrorCategory, truncateText } from './event-normalizer.mjs';
import { syncLeanCodexHome, detectSourceCodexHome } from './lean-home.mjs';
import { buildContinuePrompt, buildOrchestratorPrompt } from './prompt-builder.mjs';
import { analyzeJobReview, evaluateIntegrationGate } from './review-gate.mjs';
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
  createDirtyTrackedSnapshot,
  createWorktree,
  detectOwnedPathOverlaps,
  dryRunBatchWorktreePatches,
  inspectRepo,
} from './worktree.mjs';
import { ExecBackend } from './backends/exec-backend.mjs';
import { AppServerBackend } from './backends/app-server-backend.mjs';
import { HostConversationTracker } from './host-conversation.mjs';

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
    this.maxRetainedJobs = options.maxRetainedJobs ?? 200;
    this.maxRetainedBatches = options.maxRetainedBatches ?? 50;
    this._uiRev = 1;
    this._uiWaiters = new Set();
    this._uiCoalesceTimer = null;
    this.hostTracker =
      options.hostTracker ||
      new HostConversationTracker({
        stateDir: this.config.stateDir,
        annotationsDir: options.annotationsDir ?? null,
        onActiveChange: () => this._notifyUi(50),
      });
    this._closed = false;
    try {
      this.traceStore.reconcileAllOrphanedRuns({ activeJobsMap: this.jobs });
    } catch {
      // ignore startup reconciliation errors
    }
  }

  _reconcileDiskJob(jobId, opts = {}) {
    try {
      return this.traceStore.reconcileOrphanedRun(jobId, { activeJobsMap: this.jobs, ...opts });
    } catch {
      return { reconciled: false, status: null };
    }
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    if (this._uiCoalesceTimer) {
      clearTimeout(this._uiCoalesceTimer);
      this._uiCoalesceTimer = null;
    }
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') {
        this.scheduler.removeQueued(job.job_id);
        job._finalizeQueuedCancel?.('MCP server shutting down.');
      } else if (job.status === 'running') {
        try {
          job.cancelFn?.();
        } catch {
          // ignore
        }
        try {
          this.traceStore.reconcileOrphanedRun(job.job_id, {
            activeJobsMap: null,
            forceCancel: true,
            reason: 'MCP server shut down while job was running.',
          });
        } catch {
          // ignore
        }
      }
    }
    this.hostTracker?.close();
  }

  _pruneFinishedCaches() {
    if (this.jobs.size > this.maxRetainedJobs) {
      for (const [id, job] of this.jobs.entries()) {
        if (this.jobs.size <= this.maxRetainedJobs) break;
        if (isTerminalStatus(job.status)) {
          this.jobs.delete(id);
        }
      }
    }
    if (this.batches.size > this.maxRetainedBatches) {
      for (const [bid, batch] of this.batches.entries()) {
        if (this.batches.size <= this.maxRetainedBatches) break;
        const allTerminal = (batch.workers || []).every((w) => {
          const mem = this.jobs.get(w.job_id);
          return !mem || isTerminalStatus(mem.status);
        });
        if (allTerminal) {
          this.batches.delete(bid);
        }
      }
    }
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
      if (preferParentWorktree && parentMeta?.worktree_path && fs.existsSync(parentMeta.worktree_path)) {
        resolved = path.resolve(parentMeta.worktree_path);
      } else if (parentMeta?.cwd && !hostRoot && fs.existsSync(parentMeta.cwd)) {
        resolved = path.resolve(parentMeta.cwd);
      } else if (preferParentWorktree && parentMeta?.cwd && fs.existsSync(parentMeta.cwd)) {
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

  _countScopedStatus(status, { scope = 'all', hostConversationId = null } = {}) {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== status) continue;
      if (this.traceStore._matchesConversationScope(job.host_conversation_id || null, { scope, hostConversationId })) {
        count += 1;
      }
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
        host_conversation_id: job.host_conversation_id || null,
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
        host_conversation_id: job.host_conversation_id || null,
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
      host_conversation_id: job.host_conversation_id || null,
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
      ...(job.error_category ? { error_category: job.error_category } : {}),
      ...(job.last_error ? { last_error: job.last_error } : {}),
      ...(job.fast_failed ? { fast_failed: true } : {}),
      host_facts: job.host_facts,
      host_audit: job.host_audit || null,
      execution_audit: job.execution_audit,
      context_metrics: job.context_metrics,
      lean_info: job.lean_info || null,
      artifacts: job.runCtx.meta.artifacts,
    };
  }

  _hydrateJobReviewState(jobId, mem = null, meta = null) {
    const resolvedMeta = meta || mem?.runCtx?.meta || this.traceStore.getRunMeta(jobId) || {};
    let hostAudit = mem?.host_audit || null;
    if (!hostAudit && resolvedMeta.artifacts?.handback_json && fs.existsSync(resolvedMeta.artifacts.handback_json)) {
      try {
        hostAudit = JSON.parse(fs.readFileSync(resolvedMeta.artifacts.handback_json, 'utf8')).host_audit || null;
      } catch {
        hostAudit = null;
      }
    }
    const reviewState = resolvedMeta.review_state && typeof resolvedMeta.review_state === 'object' ? resolvedMeta.review_state : {};
    const hostFacts = mem?.host_facts || null;
    const hasChanges = Boolean(
      reviewState.has_changes ??
        hostAudit?.requires_review ??
        ((hostFacts?.changed_files?.length || 0) > 0 ||
          (resolvedMeta.artifacts?.changes_patch &&
            fs.existsSync(resolvedMeta.artifacts.changes_patch) &&
            fs.statSync(resolvedMeta.artifacts.changes_patch).size > 0)),
    );
    const diffInspected = Boolean(
      hostAudit?.diff_inspected || reviewState.diff_inspected || !hasChanges,
    );
    const blockingFlags = Array.isArray(hostAudit?.blocking_flags)
      ? hostAudit.blocking_flags
      : Array.isArray(reviewState.blocking_flags)
        ? reviewState.blocking_flags
        : [];
    return {
      job_id: jobId,
      repo_root: resolvedMeta.repo_root || resolvedMeta.base_cwd || null,
      cwd: resolvedMeta.cwd || null,
      ended_at: mem?.ended_at || resolvedMeta.ended_at || null,
      has_changes: hasChanges,
      diff_inspected: diffInspected,
      blocking_flags: blockingFlags,
      host_audit: hostAudit,
    };
  }

  _hasIndependentReviewAfter(targetJobs = [], reviewerJobId = null) {
    const normalizePath = (p) => (p ? (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)) : '');
    const maxEndedMs = targetJobs.reduce((maxMs, j) => {
      const ms = Date.parse(j?.ended_at || '');
      return Number.isFinite(ms) ? Math.max(maxMs, ms) : maxMs;
    }, 0);
    const targetRoots = new Set(targetJobs.map((j) => normalizePath(j?.repo_root || j?.cwd)).filter(Boolean));

    const isValidReviewer = (rec, handbackSummary = '') => {
      if (!rec) return false;
      if (rec.status !== 'completed') return false;
      if (rec.role !== 'reviewer' && rec.action !== 'review') return false;
      if (/VERDICT\s*:\s*REQUEST_CHANGES/i.test(String(handbackSummary || rec.handback_summary || ''))) return false;
      const revEndMs = Date.parse(rec.ended_at || '');
      if (maxEndedMs > 0 && Number.isFinite(revEndMs) && revEndMs < maxEndedMs) return false;
      if (targetRoots.size > 0 && rec.cwd) {
        const revPath = normalizePath(rec.repo_root || rec.base_cwd || rec.cwd);
        if (revPath && !targetRoots.has(revPath) && !Array.from(targetRoots).some((r) => this._isPathInside(revPath, r))) {
          return false;
        }
      }
      return true;
    };

    if (reviewerJobId) {
      const mem = this.jobs.get(reviewerJobId);
      const rec = mem ? { ...mem.runCtx.meta, status: mem.status, ended_at: mem.ended_at } : this.traceStore.getRunMeta(reviewerJobId);
      return isValidReviewer(rec, mem?.handback?.summary || '');
    }

    for (const job of this.jobs.values()) {
      if (isValidReviewer({ ...job.runCtx.meta, status: job.status, ended_at: job.ended_at }, job.handback?.summary || '')) {
        return true;
      }
    }
    const recent = this.traceStore.listHistory({ limit: 40 });
    return recent.some((rec) => isValidReviewer(rec));
  }

  _maybeInlineDiffForReport(job, report, { budgetBytes = null } = {}) {
    if (!report || !report.host_audit || !report.host_audit.requires_review) return 0;
    const audit = report.host_audit;
    const maxBudget = budgetBytes ?? this.config.inlineDiffMaxBytes ?? 6144;
    if (audit.inline_eligible && audit.diff_bytes > 0 && audit.diff_bytes <= maxBudget) {
      const patchPath = job?.runCtx?.files?.patchPath || report.artifacts?.changes_patch;
      if (patchPath && fs.existsSync(patchPath)) {
        try {
          const patchText = fs.readFileSync(patchPath, 'utf8');
          const bytes = Buffer.byteLength(patchText, 'utf8');
          if (bytes > 0 && bytes <= maxBudget) {
            report.diff_preview = patchText;
            audit.diff_inspected = true;
            audit.diff_inspected_via = 'inline';
            if (job?.host_audit) {
              job.host_audit.diff_inspected = true;
              job.host_audit.diff_inspected_via = 'inline';
            }
            this.traceStore.recordReviewUpdate(report.job_id, {
              diff_inspected: true,
              diff_inspected_via: 'inline',
              diff_inspected_at: new Date().toISOString(),
            });
            return bytes;
          }
        } catch {
          // ignore patch read errors
        }
      }
    }
    if (!audit.diff_inspected) {
      report.diff_omitted_reason =
        `Diff (${audit.diff_lines} lines, ${audit.diff_bytes} bytes) omitted from inline output. ` +
        `Inspect via codex_manage(action="diff", job_id="${report.job_id}") or run an independent reviewer before applying.`;
    }
    return 0;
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
    verifyCommands = [],
    parentJobId = null,
    hostConversationId = null,
    hostConversationTitle = null,
    batchId = null,
    batchTitle = null,
    role = 'worker',
    workerName = null,
    workerIndex = null,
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
    isWrite = null,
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
        host_conversation_id: hostConversationId,
        host_conversation_title: hostConversationTitle,
        batch_id: batchId,
        batch_title: batchTitle,
        role,
        worker_name: workerName,
        worker_index: Number.isInteger(workerIndex) ? workerIndex : null,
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
        base_mode: worktreeInfo?.base_mode || null,
        base_commit: worktreeInfo?.base_commit || null,
        dirty_snapshot_commit: worktreeInfo?.dirty_snapshot_commit || null,
        server_pid: process.pid,
        owned_paths: ownedPaths,
        readonly_paths: readonlyPaths,
        verify_commands: verifyCommands,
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
      host_conversation_id: hostConversationId,
      host_conversation_title: hostConversationTitle,
      batch_id: batchId,
      batch_title: batchTitle,
      role,
      worker_name: workerName,
      worker_index: Number.isInteger(workerIndex) ? workerIndex : null,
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
      base_commit: worktreeInfo?.base_commit || null,
      owned_paths: ownedPaths,
      readonly_paths: readonlyPaths,
      verify_commands: verifyCommands,
      baseline_dirty_files: repoInfo?.dirty_files || [],
      baseline_dirty_snapshot: repoInfo?.dirty_snapshot || null,
      runCtx,
      handback: null,
      error_category: null,
      last_error: null,
      fast_failed: false,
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
    this._pruneFinishedCaches();
    this._notifyUi(0);

    const finalizeNonRun = (finalStatus, summaryText, releaseSlot = null) => {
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
      job.handle = null;
      job.cancelFn = null;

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
      releaseSlot?.();
      resolveDone(job);
    };

    job._finalizeQueuedCancel = (reason = 'Cancelled while queued.') => {
      finalizeNonRun('cancelled', reason);
    };

    const startCallback = async (releaseSlot) => {
      if (job.status === 'cancelled' || job.status === 'skipped') {
        releaseSlot?.();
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
            job.base_commit = wt.base_commit || null;
            job.execCwd = wt.worktree_path;
            execCwd = wt.worktree_path;
            this.traceStore.updateRunMeta(
              runCtx,
              {
                cwd: wt.worktree_path,
                worktree_path: wt.worktree_path,
                branch_name: wt.branch_name,
                base_mode: wt.base_mode || null,
                base_commit: wt.base_commit || null,
                dirty_snapshot_commit: wt.dirty_snapshot_commit || null,
                status: 'running',
                started_at: startIso,
              },
              { appendIndex: true },
            );
          }
        } catch (wtErr) {
          this.traceStore.appendStderr(runCtx, `\n[codex-orchestrator] Worktree creation error: ${wtErr.stack || wtErr.message}\n`);
          finalizeNonRun('failed', `Failed to create worktree: ${wtErr.message}`, releaseSlot);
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
        finalizeNonRun('failed', `Failed to execute Codex CLI: ${spawnSyncErr.message}`, releaseSlot);
        return;
      }

      job.handle = handle;
      job.cancelFn = handle.cancel;
      job.pid = handle.pid;
      job.lean_info = handle.leanInfo || null;
      this.traceStore.updateRunMeta(
        runCtx,
        {
          pid: handle.pid || null,
          status: 'running',
          started_at: startIso,
        },
        { appendIndex: false },
      );

      await handle.promise
        .then(async (res) => {
          const endedAt = new Date().toISOString();
          const durationMs = Date.parse(endedAt) - Date.parse(startIso);
          const finalStatus = res.cancelled ? 'cancelled' : res.exitCode === 0 ? 'completed' : 'failed';

          const isReadOnlyInherit =
            (sandbox || this.config.defaultSandbox) === 'read-only' && workspaceMode !== 'worktree';

          let changes;
          let captureError = null;
          if (isReadOnlyInherit) {
            changes = {
              is_git_repo: repoInfo?.is_git_repo ?? false,
              changed_files: [],
              diff_stat: '',
              patch_text: '',
              patch_truncated: false,
              skipped_untracked_inline_count: 0,
              head_commit: repoInfo?.head_commit ?? null,
            };
          } else {
            try {
              changes = await captureChanges({
                cwd: execCwd,
                baseCommit: workspaceMode === 'worktree' ? job.base_commit : null,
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
          const lastAuditError =
            executionAudit.errors.length > 0
              ? executionAudit.errors[executionAudit.errors.length - 1].summary
              : null;
          const resolvedLastError = res.lastError || res.handback?.error || lastAuditError || null;
          const resolvedErrorCategory =
            res.errorCategory ||
            res.handback?.error_category ||
            (resolvedLastError && finalStatus !== 'completed' ? classifyErrorCategory(resolvedLastError) : null);
          const resolvedFastFailed = Boolean(res.fastFailed || res.handback?.fast_failed);
          job.error_category = resolvedErrorCategory;
          job.last_error = resolvedLastError ? truncateText(resolvedLastError, 1200) : null;
          job.fast_failed = resolvedFastFailed;
          job.host_facts = hostFacts;
          job.execution_audit = executionAudit;
          job.handle = null;
          job.cancelFn = null;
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
          job.host_audit = analyzeJobReview({
            handback: res.handback,
            hostFacts,
            executionAudit,
            patchText: changes.patch_text,
            requiredVerifyCommands: job.verify_commands || [],
            config: this.config,
          });

          this.traceStore.finalizeRun(runCtx, {
            meta: {
              thread_id: job.thread_id,
              status: finalStatus,
              started_at: startIso,
              ended_at: endedAt,
              duration_ms: durationMs,
              exit_code: res.exitCode,
              ...(job.error_category ? { error_category: job.error_category } : {}),
              ...(job.last_error ? { last_error: job.last_error } : {}),
              ...(job.fast_failed ? { fast_failed: true } : {}),
              usage: executionAudit.usage,
              context_metrics: contextMetrics,
              lean_info: job.lean_info,
            },
            handback: res.handback,
            hostFacts,
            hostAudit: job.host_audit,
            patchText: changes.patch_text,
          });

          this._notifyUi(0);
          releaseSlot?.();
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
          job.error_category = classifyErrorCategory(err.message) || 'runtime_error';
          job.last_error = truncateText(err.message, 1200);
          job.fast_failed = false;
          job.host_facts = hostFacts;
          job.execution_audit = executionAudit;
          job.context_metrics = contextMetrics;
          job.handle = null;
          job.cancelFn = null;

          this.traceStore.finalizeRun(runCtx, {
            meta: {
              thread_id: job.thread_id,
              status: 'failed',
              started_at: startIso,
              ended_at: endedAt,
              duration_ms: durationMs,
              exit_code: 1,
              error: err.message,
              error_category: job.error_category,
              last_error: job.last_error,
              context_metrics: contextMetrics,
            },
            handback: fallbackHandback,
            hostFacts,
            patchText: '',
          });

          this._notifyUi(0);
          releaseSlot?.();
          resolveDone(job);
        });
    };

    const effectiveSandbox = sandbox || this.config.defaultSandbox;
    const isReadOnlyOwned = Array.isArray(ownedPaths) && ownedPaths.length === 0;
    const isWriteJob =
      typeof isWrite === 'boolean'
        ? isWrite
        : effectiveSandbox !== 'read-only' && !(role === 'verifier' && isReadOnlyOwned);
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

    const report = this._formatJobReport(job);
    if (isTerminalStatus(job.status) && !batchId) {
      this._maybeInlineDiffForReport(job, report);
      if (report.host_audit?.requires_review && report.workspace_mode === 'worktree' && report.status === 'completed') {
        const flagNote =
          report.host_audit.blocking_flags?.length > 0
            ? ` Blocking host_audit flags: [${report.host_audit.blocking_flags.join(', ')}].`
            : '';
        report.recommended_next_action =
          report.host_audit.diff_inspected
            ? `Review inline diff_preview against invariants.${flagNote} Fix via codex_continue or apply via codex_manage(action="apply", job_id="${report.job_id}", review_note="...").`
            : `Inspect omitted diff via codex_manage(action="diff", job_id="${report.job_id}") (or run codex_review) before applying.${flagNote}`;
      }
    }
    return report;
  }

  async dispatchRun(params, callMeta = null) {
    const { cwd: baseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      preferParentWorktree: false,
    });

    const hostConv = this.hostTracker.resolveDispatchConversation({
      explicitConversationId: params.host_conversation_id || params.conversation_id,
      callMeta,
      toolName: 'codex_run',
      cwd: baseCwd,
      keyText: params.goal || '',
    });

    const repoInfo = await inspectRepo(baseCwd);
    const roleCfg = resolveRoleConfig(params.role, params, this.config, {
      isParallelWriteBatch: false,
      preferWorktree: Boolean(this.config.singleWorkerWorktree && this.config.reviewGateMode !== 'off'),
      isGitRepo: repoInfo.is_git_repo,
    });

    const sandbox = roleCfg.sandbox;
    const isWrite =
      sandbox !== 'read-only' &&
      (roleCfg.preset?.mutatesSource !== false ||
        (Array.isArray(roleCfg.owned_paths) && roleCfg.owned_paths.length > 0));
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
      verifyCommands: Array.isArray(params.verify_commands) ? params.verify_commands : [],
      parentJobId: null,
      hostConversationId: hostConv.conversation_id,
      hostConversationTitle: hostConv.title,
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
      isWrite,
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
            safeDirectories: workspaceMode === 'worktree' ? [execCwd, repoInfo?.repo_root].filter(Boolean) : [],
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchContinue(params, callMeta = null) {
    const { thread_id } = params;
    if (!thread_id) throw new Error('thread_id is required for codex_continue');

    const parent = this._findParentByThreadId(thread_id);
    const continueSandbox = params.sandbox || parent?.latestMeta?.sandbox || this.config.defaultSandbox;
    this._assertConcurrency({ allowQueue: params.allow_queue !== false, isWrite: continueSandbox !== 'read-only' });
    const parentWorktreeExists = Boolean(
      parent?.latestMeta?.worktree_path && fs.existsSync(parent.latestMeta.worktree_path),
    );
    const { cwd: execCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      parentMeta: parent?.latestMeta || null,
      preferParentWorktree: parentWorktreeExists,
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
    const workerIndex = Number.isInteger(parent?.latestMeta?.worker_index) ? parent.latestMeta.worker_index : null;
    const batchId = parent?.latestMeta?.batch_id || null;
    const hostConv = this.hostTracker.resolveDispatchConversation({
      explicitConversationId: params.host_conversation_id || params.conversation_id,
      callMeta,
      toolName: 'codex_continue',
      cwd: execCwd,
      keyText: params.review_feedback || '',
      parentConversationId: parent?.latestMeta?.host_conversation_id || null,
    });

    return this._launchJob({
      action: 'continue',
      goal: params.review_feedback,
      baseCwd,
      execCwd,
      workspaceMode: parentWorktreeExists ? (parent?.latestMeta?.workspace_mode || 'inherit') : 'inherit',
      worktreeInfo: parentWorktreeExists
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
      hostConversationId: hostConv.conversation_id,
      hostConversationTitle: hostConv.title,
      batchId,
      role,
      workerName,
      workerIndex,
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
            safeDirectories: parentWorktreeExists ? [execCwd, repoInfo?.repo_root].filter(Boolean) : [],
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchFork(params, callMeta = null) {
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
    const hostConv = this.hostTracker.resolveDispatchConversation({
      explicitConversationId: params.host_conversation_id || params.conversation_id,
      callMeta,
      toolName: 'codex_fork',
      cwd: baseCwd,
      keyText: params.goal || '',
      parentConversationId: parent?.latestMeta?.host_conversation_id || null,
    });

    return this._launchJob({
      jobId,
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
      hostConversationId: hostConv.conversation_id,
      hostConversationTitle: hostConv.title,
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
            safeDirectories: workspaceMode === 'worktree' ? [execCwd, repoInfo?.repo_root].filter(Boolean) : [],
            extraConfig: params.extra_config,
          },
          callbacks,
        ),
    });
  }

  async dispatchReview(params, callMeta = null) {
    this._assertConcurrency({ allowQueue: params.allow_queue !== false, isWrite: false });
    const { cwd: baseCwd, hostRoot, cwdMismatchWarning } = await this._resolveTargetCwd({
      requestedCwd: params.cwd,
      preferParentWorktree: false,
    });
    const hostConv = this.hostTracker.resolveDispatchConversation({
      explicitConversationId: params.host_conversation_id || params.conversation_id,
      callMeta,
      toolName: 'codex_review',
      cwd: baseCwd,
      keyText: params.title || params.instructions || '',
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
      hostConversationId: hostConv.conversation_id,
      hostConversationTitle: hostConv.title,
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
    const auditErrors = Array.isArray(report.execution_audit?.errors) ? report.execution_audit.errors : [];
    const errorCount = auditErrors.length || report.error_count || 0;
    const lastError =
      report.last_error ||
      report.handback?.error ||
      (auditErrors.length > 0 ? auditErrors[auditErrors.length - 1].summary : null) ||
      report.error ||
      null;
    const errorCategory =
      report.error_category ||
      report.handback?.error_category ||
      (lastError && report.status !== 'completed' ? classifyErrorCategory(lastError) : null);
    const hasFailureOrError =
      report.status !== 'completed' ||
      (report.handback?.status && report.handback.status !== 'completed') ||
      errorCount > 0 ||
      Boolean(lastError);

    return {
      job_id: report.job_id,
      worker_name: report.worker_name || null,
      role: report.role || 'worker',
      thread_id: report.thread_id || null,
      status: report.status,
      workspace_mode: report.workspace_mode,
      duration_ms: report.duration_ms ?? null,
      queue_wait_ms: report.queue_wait_ms ?? 0,
      ...(hasFailureOrError
        ? {
            exit_code: report.exit_code ?? null,
            error_count: errorCount,
            ...(errorCategory ? { error_category: errorCategory } : {}),
            ...(lastError ? { last_error: truncateText(lastError, 600) } : {}),
            ...(report.fast_failed || report.handback?.fast_failed ? { fast_failed: true } : {}),
          }
        : {}),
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
      ...(report.host_audit
        ? {
            host_audit: {
              requires_review: report.host_audit.requires_review,
              diff_lines: report.host_audit.diff_lines,
              diff_bytes: report.host_audit.diff_bytes,
              diff_inspected: report.host_audit.diff_inspected,
              blocking_flags: report.host_audit.blocking_flags || [],
              warning_flags: report.host_audit.warning_flags || [],
              commands_summary: report.host_audit.commands_summary || null,
            },
          }
        : {}),
      ...(report.diff_preview ? { diff_preview: report.diff_preview } : {}),
      ...(report.diff_omitted_reason ? { diff_omitted_reason: report.diff_omitted_reason } : {}),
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
    else if ((counts.failed > 0 || counts.cancelled > 0 || counts.skipped > 0) && counts.completed > 0) status = 'partial_failed';
    else if (counts.failed > 0 || counts.skipped > 0 || counts.cancelled > 0) status = 'failed';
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

  async dispatchBatch(params = {}, callMeta = null) {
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

    const isMutatingTask = (task, prelimCfg) => {
      if (prelimCfg.sandbox === 'read-only') return false;
      if (prelimCfg.preset?.mutatesSource === false) {
        return Array.isArray(task.owned_paths) && task.owned_paths.length > 0;
      }
      return true;
    };

    // Preliminary pass (before serialize edges) to identify mutating write tasks
    const prelimEntries = normalizedTasks.map((t) => {
      const prelimCfg = resolveRoleConfig(t.role, t, this.config, {
        isParallelWriteBatch: false,
        isGitRepo: batchRepoInfo.is_git_repo,
      });
      return {
        ...t,
        prelimCfg,
        mutatesSource: isMutatingTask(t, prelimCfg),
      };
    });

    const overlapPolicy = params.overlap_policy || 'reject';
    let overlaps = detectOwnedPathOverlaps(
      prelimEntries.map((t) => ({
        id: t.id,
        sandbox: t.mutatesSource ? t.prelimCfg.sandbox : 'read-only',
        owned_paths: t.prelimCfg.owned_paths,
      })),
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
      const byId = new Map(prelimEntries.map((t) => [t.id, t]));
      for (const ov of overlaps) {
        const idxA = prelimEntries.findIndex((t) => t.id === ov.taskA);
        const idxB = prelimEntries.findIndex((t) => t.id === ov.taskB);
        const earlier = idxA < idxB ? ov.taskA : ov.taskB;
        const later = idxA < idxB ? ov.taskB : ov.taskA;
        const laterTask = byId.get(later);
        if (laterTask && !laterTask.depends_on.includes(earlier)) {
          laterTask.depends_on.push(earlier);
        }
      }
      dag = this._validateBatchDag(prelimEntries);
      overlaps = [];
    }

    // Resolve final role config per task based on whether it has any CONCURRENT mutating peer.
    // Keep ordered overlapping tasks (depends_on / serialize) on inherit so downstream sees upstream edits.
    const preferSingleWorktree = Boolean(this.config.singleWorkerWorktree && this.config.reviewGateMode !== 'off');
    const resolvedTasks = prelimEntries.map((t) => {
      const hasConcurrentMutatingPeer =
        t.mutatesSource &&
        prelimEntries.some((other) => other.id !== t.id && other.mutatesSource && !dag.areOrdered(t.id, other.id));
      const hasOrderedOverlappingMutatingPeer =
        t.mutatesSource &&
        prelimEntries.some((other) => {
          if (other.id === t.id || !other.mutatesSource || !dag.areOrdered(t.id, other.id)) return false;
          return (
            detectOwnedPathOverlaps([
              { id: t.id, sandbox: t.prelimCfg.sandbox, owned_paths: t.prelimCfg.owned_paths },
              { id: other.id, sandbox: other.prelimCfg.sandbox, owned_paths: other.prelimCfg.owned_paths },
            ]).length > 0
          );
        });
      const roleCfg = resolveRoleConfig(t.role, t, this.config, {
        isParallelWriteBatch: hasConcurrentMutatingPeer,
        preferWorktree: preferSingleWorktree && !hasOrderedOverlappingMutatingPeer,
        isGitRepo: batchRepoInfo.is_git_repo,
      });
      return {
        ...t,
        roleCfg,
      };
    });

    // Reject impossible combinations where two ordered worktree tasks overlap owned_paths
    const resolvedById = new Map(resolvedTasks.map((t) => [t.id, t]));
    for (const t of resolvedTasks) {
      if (t.roleCfg.workspace_mode !== 'worktree' || !t.mutatesSource) continue;
      for (const other of resolvedTasks) {
        if (other.id === t.id || !dag.areOrdered(t.id, other.id)) continue;
        if (other.roleCfg.workspace_mode === 'worktree' && other.mutatesSource) {
          const orderedOverlap = detectOwnedPathOverlaps([
            { id: t.id, sandbox: t.roleCfg.sandbox, owned_paths: t.roleCfg.owned_paths },
            { id: other.id, sandbox: other.roleCfg.sandbox, owned_paths: other.roleCfg.owned_paths },
          ]);
          if (orderedOverlap.length > 0) {
            throw new Error(
              `Ordered tasks "${t.id}" and "${other.id}" both use workspace_mode="worktree" with overlapping owned_paths; downstream worktrees branch from HEAD and will not see upstream worktree edits. Split them into separate batches with codex_integrate in between or use workspace_mode="inherit".`,
            );
          }
        }
      }
    }

    const autoIsolateReadonly = params.auto_isolate_readonly !== false;
    if (autoIsolateReadonly) {
      for (const t of resolvedTasks) {
        if (t.roleCfg.sandbox === 'read-only') continue;
        const siblingOwned = [];
        for (const other of resolvedTasks) {
          if (other.id === t.id) continue;
          if (!other.mutatesSource) continue;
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

    // Pure pre-validation of every task cwd & git repo BEFORE creating any batch/job records
    const taskPreJobs = [];
    for (const t of resolvedTasks) {
      const taskCwdRes = t.cwd
        ? await this._resolveTargetCwd({ requestedCwd: t.cwd, preferParentWorktree: false })
        : { cwd: batchBaseCwd, hostRoot, cwdMismatchWarning };
      const taskBaseCwd = taskCwdRes.cwd;
      const taskRepoInfo = taskBaseCwd === batchBaseCwd ? batchRepoInfo : await inspectRepo(taskBaseCwd);
      const workspaceMode = t.roleCfg.workspace_mode;

      if (workspaceMode === 'worktree' && !taskRepoInfo.is_git_repo) {
        throw new Error(`Task "${t.id}" requires workspace_mode="worktree" in a Git repo, but ${taskBaseCwd} is not a git repo.`);
      }

      taskPreJobs.push({
        ...t,
        jobId: makeJobId(),
        taskCwdRes,
        taskBaseCwd,
        taskRepoInfo,
      });
    }

    // Pre-sync lean-codex-home once before launching batch
    const anyLean = taskPreJobs.some((t) => (t.lean_mode ?? this.config.defaultLeanMode) !== false);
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
    const batchTitle = params.title || `Batch (${taskPreJobs.length} workers)`;
    const createdAt = new Date().toISOString();
    const hostConv = this.hostTracker.resolveDispatchConversation({
      explicitConversationId: params.host_conversation_id || params.conversation_id,
      callMeta,
      toolName: 'codex_batch',
      cwd: batchBaseCwd,
      keyText: params.title || taskPreJobs[0]?.goal || '',
    });

    const taskJobMap = new Map();
    for (const t of taskPreJobs) {
      taskJobMap.set(t.id, t.jobId);
    }

    const batchMeta = {
      batch_id: batchId,
      title: batchTitle,
      cwd: batchBaseCwd,
      host_conversation_id: hostConv.conversation_id,
      host_conversation_title: hostConv.title,
      created_at: createdAt,
      workers: taskPreJobs.map((t, idx) => ({
        id: t.id,
        job_id: t.jobId,
        worker_name: t.worker_name,
        worker_index: idx,
        role: t.roleCfg.role,
        goal: truncateText(t.goal || '', 200),
        workspace_mode: t.roleCfg.workspace_mode,
        depends_on: t.depends_on,
        status: 'queued',
      })),
    };
    this._pruneFinishedCaches();
    this.batches.set(batchId, batchMeta);
    this.traceStore.saveBatchMeta(batchMeta);

    // Capture a single atomic dirty_tracked snapshot per repo before any worktrees are created
    const dirtySnapshotsByRepo = new Map();
    for (const t of taskPreJobs) {
      if (
        t.roleCfg.workspace_mode === 'worktree' &&
        (t.base_mode || 'head') === 'dirty_tracked' &&
        (t.base_ref || 'HEAD') === 'HEAD' &&
        t.taskRepoInfo?.repo_root &&
        !dirtySnapshotsByRepo.has(t.taskRepoInfo.repo_root)
      ) {
        const snap = await createDirtyTrackedSnapshot(t.taskRepoInfo.repo_root);
        dirtySnapshotsByRepo.set(t.taskRepoInfo.repo_root, snap);
      }
    }

    const launchPromises = [];
    for (let idx = 0; idx < taskPreJobs.length; idx += 1) {
      const t = taskPreJobs[idx];
      const { taskCwdRes, taskBaseCwd, taskRepoInfo } = t;
      const workspaceMode = t.roleCfg.workspace_mode;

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
                precomputedDirtySnapshot: dirtySnapshotsByRepo.get(taskRepoInfo.repo_root) || null,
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
            depJob.handback?.status === 'blocked' ||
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
          verifyCommands: Array.isArray(t.verify_commands) ? t.verify_commands : [],
          parentJobId: null,
          hostConversationId: hostConv.conversation_id,
          hostConversationTitle: hostConv.title,
          batchId,
          batchTitle,
          role: t.roleCfg.role,
          workerName: t.worker_name,
          workerIndex: idx,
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
          isWrite: t.mutatesSource,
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
                safeDirectories: workspaceMode === 'worktree' ? [runtimeCtx.execCwd, taskRepoInfo?.repo_root].filter(Boolean) : [],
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
    let remainingInlineBytes = this.config.batchInlineDiffMaxBytes ?? 12288;
    for (const r of reports) {
      if (isTerminalStatus(r.status) && r.host_audit?.requires_review) {
        const used = this._maybeInlineDiffForReport(this.jobs.get(r.job_id), r, { budgetBytes: remainingInlineBytes });
        remainingInlineBytes = Math.max(0, remainingInlineBytes - used);
      }
    }
    const { counts, status } = this._computeBatchCounts(reports);
    const stillRunning = reports.filter((r) => !isTerminalStatus(r.status)).map((r) => r.job_id);
    const hasWorktreeChanges = reports.some(
      (r) => r.workspace_mode === 'worktree' && r.status === 'completed' && (r.host_facts?.changed_files?.length || 0) > 0,
    );
    const hasAnyWorktree = reports.some(
      (r) => r.workspace_mode === 'worktree' && (r.worktree_path || r.branch_name),
    );
    const allWorktreeInspected = reports
      .filter((r) => r.workspace_mode === 'worktree' && r.status === 'completed' && r.host_audit?.requires_review)
      .every((r) => r.host_audit.diff_inspected);
    const blockingFlagJobs = reports
      .filter((r) => (r.host_audit?.blocking_flags?.length || 0) > 0)
      .map((r) => `${r.worker_name || r.job_id}[${r.host_audit.blocking_flags.join(',')}]`);

    const compactOutput = params.compact_output !== false;
    const compactReports = compactOutput ? reports.map((r) => this._buildCompactJobDigest(r)) : reports;
    const nonCompletedCount = counts.failed + counts.cancelled + counts.skipped;
    const policyRefusalWorkers = compactReports
      .filter((r) => (r.error_category || r.handback?.error_category) === 'policy_refusal')
      .map((r) => r.worker_name || r.job_id);
    const blockedOrReplanWorkers = compactReports
      .filter(
        (r) =>
          r.status === 'completed' &&
          ['blocked', 'replan_required', 'failed'].includes(r.handback?.status),
      )
      .map((r) => r.worker_name || r.job_id);

    let recommendedNextAction = 'Review worker summaries and deliver final answer.';
    if (stillRunning.length > 0) {
      recommendedNextAction = `Call codex_wait(batch_id="${batchId}", mode="all") to wait for ${stillRunning.length} remaining worker(s).`;
    } else if (policyRefusalWorkers.length > 0) {
      const cleanupHint = hasAnyWorktree
        ? ` Clean up unused worktrees with codex_integrate(batch_id="${batchId}", action="cleanup") if needed.`
        : '';
      recommendedNextAction =
        `Worker(s) [${policyRefusalWorkers.join(', ')}] hit an upstream policy_refusal safety filter and fast-failed. ` +
        `Rephrase the affected goal/context using neutral engineering wording and re-dispatch via codex_run (or complete locally if small).${cleanupHint}`;
    } else if (hasAnyWorktree && nonCompletedCount > 0) {
      recommendedNextAction = `Review failed/cancelled workers before integrating: inspect last_error, call codex_integrate(batch_id="${batchId}", action="cleanup") to discard, or resolve failures first.`;
    } else if (nonCompletedCount > 0) {
      recommendedNextAction =
        `${nonCompletedCount} worker(s) did not complete (failed=${counts.failed}, cancelled=${counts.cancelled}, skipped=${counts.skipped}). ` +
        `Inspect last_error/error_category and re-dispatch failed tasks via codex_run or complete locally before delivering final answer.`;
    } else if (blockedOrReplanWorkers.length > 0) {
      recommendedNextAction = `Worker(s) [${blockedOrReplanWorkers.join(', ')}] reported blocked/replan_required/failed handback status. Resolve questions_for_orchestrator or replan before proceeding.`;
    } else if (hasWorktreeChanges) {
      const reviewPrefix = !allWorktreeInspected
        ? 'REVIEW_REQUIRED: Inspect omitted diff(s) via codex_manage(action="diff") (or run codex_review), then '
        : 'Review inline diff_preview(s) against invariants, then ';
      const flagWarning = blockingFlagJobs.length > 0 ? ` Blocking host_audit flags: ${blockingFlagJobs.join('; ')}.` : '';
      recommendedNextAction =
        `${reviewPrefix}call codex_integrate(batch_id="${batchId}", action="apply_and_cleanup", review_note="...") to verify conflicts, apply patches, and clean up worktrees.${flagWarning}`;
    } else if (hasAnyWorktree) {
      recommendedNextAction = `Call codex_integrate(batch_id="${batchId}", action="cleanup") to clean up unused worktrees/branches.`;
    }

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
      jobs: compactReports,
    };
  }

  async integrateBatch({
    batch_id = null,
    job_ids = null,
    action = 'apply_and_cleanup',
    three_way = false,
    allow_out_of_scope = false,
    rollback_on_error = true,
    include_failed = false,
    review_note = '',
    waive_flags = [],
    waive_reason = '',
    reviewer_job_id = null,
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
      let meta = mem ? mem.runCtx.meta : this.traceStore.getRunMeta(id);
      if (!meta) throw new Error(`Unknown job_id: ${id}`);
      let status = mem ? mem.status : meta.status;
      let liveOtherServer = false;
      if (!mem && !isTerminalStatus(status)) {
        const rec = this._reconcileDiskJob(id, { forceCancel: action === 'cleanup' });
        if (rec?.reconciled && rec.meta) {
          meta = rec.meta;
          status = rec.status;
        } else if (rec?.live_other_server) {
          liveOtherServer = true;
        }
      }
      if (action === 'cleanup') {
        if ((mem && !isTerminalStatus(mem.status)) || liveOtherServer) {
          throw new Error(`Job ${id} is still ${status}; wait or cancel before integrating.`);
        }
      } else if (!isTerminalStatus(status)) {
        throw new Error(`Job ${id} is still ${status}; wait or cancel before integrating.`);
      }
      if (meta.workspace_mode === 'worktree') {
        if (!meta.worktree_path && !meta.branch_name) {
          continue;
        }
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
          status,
          worker_name: mem?.worker_name || meta.worker_name || null,
          repo_root: meta.repo_root || meta.base_cwd,
          cwd: meta.cwd || meta.base_cwd,
          ended_at: mem?.ended_at || meta.ended_at || null,
          worktree_path: meta.worktree_path,
          branch_name: meta.branch_name,
          patchPath: meta.artifacts?.changes_patch,
          host_facts: hostFacts,
          meta,
          mem,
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
        if (res.cleaned) {
          cleanedJobs.push(j.job_id);
          this.traceStore.recordReviewUpdate(j.job_id, { cleaned_up: true });
        } else {
          cleanupErrors.push({ job_id: j.job_id, errors: res.errors });
        }
      }
      return {
        ok: cleanupErrors.length === 0,
        batch_id,
        action,
        cleaned_jobs: cleanedJobs,
        cleanup_errors: cleanupErrors,
      };
    }

    if (!include_failed) {
      const nonCompleted = resolvedJobs.filter((j) => j.status !== 'completed');
      if (nonCompleted.length > 0) {
        return {
          ok: false,
          batch_id,
          action,
          failed_jobs: nonCompleted.map((j) => ({ job_id: j.job_id, worker_name: j.worker_name, status: j.status })),
          error: `Refusing to integrate non-completed worktree job(s): ${nonCompleted.map((j) => `${j.job_id} (${j.status})`).join(', ')}. Pass include_failed=true to override or action="cleanup" to discard.`,
        };
      }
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

    const hydratedGateJobs = resolvedJobs.map((j) => this._hydrateJobReviewState(j.job_id, j.mem, j.meta));
    const independentReviewerOk =
      this.config.reviewGateMode !== 'off' &&
      (this.config.reviewGateMode === 'strict' || hydratedGateJobs.some((j) => j.has_changes && !j.diff_inspected) || Boolean(reviewer_job_id))
        ? this._hasIndependentReviewAfter(hydratedGateJobs, reviewer_job_id)
        : false;
    const gateRes = evaluateIntegrationGate({
      jobs: hydratedGateJobs,
      reviewGateMode: this.config.reviewGateMode,
      reviewNote: review_note,
      waiveFlags: waive_flags,
      waiveReason: waive_reason,
      allowOutOfScope: allow_out_of_scope,
      independentReviewerOk,
    });
    if (!gateRes.allowed) {
      return {
        ok: false,
        gate_blocked: true,
        batch_id,
        action,
        ...gateRes,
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

    const reviewedAt = new Date().toISOString();
    const cleanedSet = new Set(cleanedJobs);
    for (const j of resolvedJobs) {
      this.traceStore.recordReviewUpdate(j.job_id, {
        integrated: true,
        cleaned_up: cleanedSet.has(j.job_id),
        review_note: String(review_note || '').trim() || null,
        waived_flags: Array.isArray(waive_flags) ? waive_flags : [],
        waive_reason: waive_reason ? String(waive_reason).trim() : null,
        reviewer_job_id: reviewer_job_id || null,
        reviewed_at: reviewedAt,
      });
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
    } else if (targetJobIds.length === 0) {
      for (const job of this.jobs.values()) {
        if (!isTerminalStatus(job.status)) {
          targetJobIds.push(job.job_id);
        }
      }
    }
    if (!Array.isArray(targetJobIds) || targetJobIds.length === 0) {
      throw new Error('job_ids array or batch_id is required');
    }

    const targets = targetJobIds.map((id) => {
      const mem = this.jobs.get(id);
      if (mem) return { id, mem };
      let disk = this.traceStore.getRunMeta(id);
      if (disk) {
        if (!isTerminalStatus(disk.status)) {
          const rec = this._reconcileDiskJob(id);
          if (rec?.reconciled && rec.meta) {
            disk = rec.meta;
          }
        }
        return { id, disk };
      }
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
    let remainingWaitInlineBytes = this.config.batchInlineDiffMaxBytes ?? 12288;
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      const r = results[i];
      if (t.mem && isTerminalStatus(r.status) && r.host_audit?.requires_review) {
        const used = this._maybeInlineDiffForReport(t.mem, r, { budgetBytes: remainingWaitInlineBytes });
        remainingWaitInlineBytes = Math.max(0, remainingWaitInlineBytes - used);
      }
    }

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

  getStatus({ job_id, batch_id = null, include_recent_events = 10, compact = true, history_limit = 5 } = {}) {
    try {
      this.traceStore.reconcileAllOrphanedRuns({ activeJobsMap: this.jobs });
    } catch {
      // ignore reconciliation errors in status
    }

    if (batch_id) {
      const batch = this.batches.get(batch_id) || this.traceStore.getBatchMeta(batch_id);
      if (!batch) throw new Error(`Unknown batch_id: ${batch_id}`);
      const reports = (batch.workers || []).map((w) => {
        const mem = this.jobs.get(w.job_id);
        if (mem) return this._formatJobReport(mem);
        this._reconcileDiskJob(w.job_id);
        return this.traceStore.getRunMeta(w.job_id) || w;
      });
      const { counts, status } = this._computeBatchCounts(reports);
      return {
        batch_id,
        title: batch.title,
        status,
        counts,
        scheduler: this.scheduler.getStats(),
        jobs: compact !== false ? reports.map((r) => this._buildCompactJobDigest(r)) : reports,
      };
    }

    if (job_id) {
      const mem = this.jobs.get(job_id);
      if (mem) {
        const report = this._formatJobReport(mem);
        const recent = mem.runCtx.timelineEvents.slice(-Math.max(0, include_recent_events));
        return { ...report, recent_events: recent };
      }
      this._reconcileDiskJob(job_id);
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
      const report = this._formatJobReport(job);
      const item = compact !== false ? this._buildCompactJobDigest(report) : report;
      if (job.status === 'running') {
        active.push(item);
      } else if (job.status === 'queued') {
        queued.push(item);
      }
    }
    const clampedHistoryLimit = Math.min(20, Math.max(1, Number(history_limit) || 5));
    const rawHistory = this.traceStore.listHistory({ limit: clampedHistoryLimit });
    const recentHistory =
      compact !== false
        ? rawHistory.map((h) => ({
            job_id: h.job_id,
            batch_id: h.batch_id || null,
            role: h.role || 'worker',
            worker_name: h.worker_name || null,
            status: h.status,
            exit_code: h.exit_code ?? null,
            duration_ms: h.duration_ms ?? null,
            started_at: h.started_at || null,
            ended_at: h.ended_at || null,
          }))
        : rawHistory;
    const stats = this.scheduler.getStats();
    const rawActiveBatches = this.traceStore.listBatchSummaries(this.jobs, { limit: 10 }).filter((b) => b.status === 'running');
    const activeBatches =
      compact !== false
        ? rawActiveBatches.map((b) => ({
            batch_id: b.batch_id,
            title: b.title,
            status: b.status,
            counts: b.counts,
            created_at: b.created_at,
            workers: (b.workers || []).map((w) => ({
              id: w.id,
              job_id: w.job_id,
              role: w.role,
              status: w.status,
              workspace_mode: w.workspace_mode,
              duration_ms: w.duration_ms ?? null,
              latest_summary: w.live_progress?.latest_summary || w.handback_summary || null,
            })),
          }))
        : rawActiveBatches;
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

  async manageJob({
    action,
    job_id,
    batch_id = null,
    message,
    max_chars = 20000,
    review_note = '',
    waive_flags = [],
    waive_reason = '',
    reviewer_job_id = null,
  } = {}) {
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
          } else if (!mem) {
            const disk = this.traceStore.getRunMeta(w.job_id);
            if (disk && !isTerminalStatus(disk.status)) {
              const rec = this._reconcileDiskJob(w.job_id, { forceCancel: true });
              if (rec?.reconciled) cancelledJobs.push(w.job_id);
            }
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
      if (!mem) {
        if (!isTerminalStatus(meta.status)) {
          const rec = this._reconcileDiskJob(job_id, { forceCancel: true });
          if (rec?.reconciled) {
            return { job_id, action, status: rec.status, orphaned: true };
          }
        }
        return { job_id, action, status: meta.status, message: 'Job is not running.' };
      }
      if (mem.status !== 'running') {
        return { job_id, action, status: mem.status, message: 'Job is not running.' };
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
      if (mem?.host_audit) {
        mem.host_audit.diff_inspected = true;
        mem.host_audit.diff_inspected_via = 'codex_manage_diff';
      }
      this.traceStore.recordReviewUpdate(job_id, {
        diff_inspected: true,
        diff_inspected_via: 'codex_manage_diff',
        diff_inspected_at: new Date().toISOString(),
      });
      const hydrated = this._hydrateJobReviewState(job_id, mem, meta);
      return {
        job_id,
        diff_stat: hostFacts?.diff_stat || '',
        changed_files: hostFacts?.changed_files || [],
        out_of_scope_edits: hostFacts?.out_of_scope_edits || [],
        host_audit: hydrated.host_audit,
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
      const hydrated = this._hydrateJobReviewState(job_id, mem, meta);
      const independentReviewerOk =
        this.config.reviewGateMode !== 'off' &&
        (this.config.reviewGateMode === 'strict' || (hydrated.has_changes && !hydrated.diff_inspected) || Boolean(reviewer_job_id))
          ? this._hasIndependentReviewAfter([hydrated], reviewer_job_id)
          : false;
      const gateRes = evaluateIntegrationGate({
        jobs: [hydrated],
        reviewGateMode: this.config.reviewGateMode,
        reviewNote: review_note,
        waiveFlags: waive_flags,
        waiveReason: waive_reason,
        independentReviewerOk,
      });
      if (!gateRes.allowed) {
        return { job_id, action, applied: false, gate_blocked: true, ...gateRes };
      }
      const repoRoot = meta.repo_root || meta.base_cwd;
      const patchPath = meta.artifacts?.changes_patch;
      const res = await applyWorktreePatch({ repoRoot, patchPath });
      if (res.applied) {
        this.traceStore.recordReviewUpdate(job_id, {
          integrated: true,
          review_note: String(review_note || '').trim() || null,
          waived_flags: Array.isArray(waive_flags) ? waive_flags : [],
          waive_reason: waive_reason ? String(waive_reason).trim() : null,
          reviewer_job_id: reviewer_job_id || null,
          reviewed_at: new Date().toISOString(),
        });
      }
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
      if (res.cleaned) {
        this.traceStore.recordReviewUpdate(job_id, { cleaned_up: true });
      }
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

  openInspector(
    { job_id = null, thread_id = null, batch_id = null, scope = 'auto', host_conversation_id = null } = {},
    callMeta = null,
  ) {
    const activeConv = this.hostTracker.getActiveConversation({
      callMeta,
      explicitConversationId: host_conversation_id,
    });
    const effectiveScope =
      scope === 'all' ? 'all' : scope === 'current' ? 'current' : activeConv?.conversation_id ? 'current' : 'all';
    const filterConvId =
      effectiveScope === 'current' ? activeConv?.conversation_id || null : host_conversation_id || null;

    const threads = this.traceStore.listThreadSummaries(this.jobs, {
      limit: 60,
      scope: effectiveScope,
      hostConversationId: filterConvId,
    });
    const batches = this.traceStore.listBatchSummaries(this.jobs, {
      limit: 30,
      scope: effectiveScope,
      hostConversationId: filterConvId,
    });
    const conversation = this.traceStore.getConversationView({
      job_id,
      thread_id,
      view_mode: 'thread',
      activeJobsMap: this.jobs,
      maxItemChars: 8000,
      scope: effectiveScope,
      hostConversationId: filterConvId,
    });
    const activeCount = this._countScopedStatus('running', { scope: effectiveScope, hostConversationId: filterConvId });
    const queuedCount = this._countScopedStatus('queued', { scope: effectiveScope, hostConversationId: filterConvId });
    const globalActiveCount = this._activeCount();
    const globalQueuedCount = this._queuedCount();
    const conversations = this.traceStore.listHostConversations(this.jobs, (id) => this.hostTracker.getTitle(id));

    const summary = {
      opened: true,
      scope: effectiveScope,
      active_conversation: activeConv,
      active_count: activeCount,
      queued_count: queuedCount,
      global_active_count: globalActiveCount,
      global_queued_count: globalQueuedCount,
      selected_job_id: conversation.job_id || null,
      selected_thread_id: conversation.thread_id || null,
      selected_batch_id: batch_id || null,
      total_threads: threads.length,
      total_batches: batches.length,
    };
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(summary) }],
      structuredContent: {
        server_rev: this._uiRev,
        scope: effectiveScope,
        active_conversation: activeConv,
        active_count: activeCount,
        queued_count: queuedCount,
        global_active_count: globalActiveCount,
        global_queued_count: globalQueuedCount,
        selected_job_id: conversation.job_id || null,
        selected_thread_id: conversation.thread_id || null,
        selected_batch_id: batch_id || null,
        threads,
        batches,
        conversations,
        conversation,
      },
    };
  }

  uiListThreads({ limit = 60, scope = 'all', host_conversation_id = null } = {}, callMeta = null) {
    const activeConv = this.hostTracker.getActiveConversation({
      callMeta,
      explicitConversationId: host_conversation_id,
    });
    const effectiveScope = scope === 'current' ? 'current' : 'all';
    const filterConvId =
      effectiveScope === 'current' ? activeConv?.conversation_id || null : host_conversation_id || null;

    const threads = this.traceStore.listThreadSummaries(this.jobs, {
      limit,
      scope: effectiveScope,
      hostConversationId: filterConvId,
    });
    const batches = this.traceStore.listBatchSummaries(this.jobs, {
      limit: 30,
      scope: effectiveScope,
      hostConversationId: filterConvId,
    });
    const conversations = this.traceStore.listHostConversations(this.jobs, (id) => this.hostTracker.getTitle(id));

    const payload = {
      server_rev: this._uiRev,
      scope: effectiveScope,
      active_conversation: activeConv,
      active_count: this._countScopedStatus('running', { scope: effectiveScope, hostConversationId: filterConvId }),
      queued_count: this._countScopedStatus('queued', { scope: effectiveScope, hostConversationId: filterConvId }),
      global_active_count: this._activeCount(),
      global_queued_count: this._queuedCount(),
      threads,
      batches,
      conversations,
    };
    return {
      __mcpToolResult: true,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  async uiPollStream(
    {
      job_id = null,
      thread_id = null,
      batch_id = null,
      view_mode = 'thread',
      scope = 'all',
      host_conversation_id = null,
      current_conversation_id = null,
      since_rev = 0,
      wait_ms = 2500,
      include_threads = true,
    } = {},
    callMeta = null,
  ) {
    const effectiveScope = scope === 'current' ? 'current' : 'all';
    const resolveActive = () =>
      this.hostTracker.getActiveConversation({
        callMeta,
        explicitConversationId: effectiveScope === 'current' ? host_conversation_id : null,
      });
    const hasConvSwitched = (activeConv) =>
      effectiveScope === 'current' &&
      (activeConv?.conversation_id || null) !== (current_conversation_id || null);

    let activeConv = resolveActive();
    const clampedWaitMs = Math.min(5000, Math.max(0, Number(wait_ms) || 0));
    if (since_rev > 0 && since_rev === this._uiRev && !hasConvSwitched(activeConv) && clampedWaitMs > 0) {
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
      activeConv = resolveActive();
    }

    const filterConvId =
      effectiveScope === 'current' ? activeConv?.conversation_id || null : host_conversation_id || null;

    if (since_rev > 0 && since_rev === this._uiRev && !hasConvSwitched(activeConv)) {
      const unchanged = {
        server_rev: this._uiRev,
        changed: false,
        scope: effectiveScope,
        active_conversation: activeConv,
        active_count: this._countScopedStatus('running', { scope: effectiveScope, hostConversationId: filterConvId }),
        queued_count: this._countScopedStatus('queued', { scope: effectiveScope, hostConversationId: filterConvId }),
        global_active_count: this._activeCount(),
        global_queued_count: this._queuedCount(),
      };
      return {
        __mcpToolResult: true,
        content: [{ type: 'text', text: JSON.stringify(unchanged) }],
        structuredContent: unchanged,
      };
    }

    const threads = include_threads
      ? this.traceStore.listThreadSummaries(this.jobs, {
          limit: 60,
          scope: effectiveScope,
          hostConversationId: filterConvId,
        })
      : undefined;
    const batches = include_threads
      ? this.traceStore.listBatchSummaries(this.jobs, {
          limit: 30,
          scope: effectiveScope,
          hostConversationId: filterConvId,
        })
      : undefined;
    const conversations = include_threads
      ? this.traceStore.listHostConversations(this.jobs, (id) => this.hostTracker.getTitle(id))
      : undefined;
    const conversation = this.traceStore.getConversationView({
      job_id,
      thread_id,
      view_mode,
      activeJobsMap: this.jobs,
      maxItemChars: 16000,
      scope: effectiveScope,
      hostConversationId: filterConvId,
    });
    const payload = {
      server_rev: this._uiRev,
      changed: true,
      scope: effectiveScope,
      active_conversation: activeConv,
      active_count: this._countScopedStatus('running', { scope: effectiveScope, hostConversationId: filterConvId }),
      queued_count: this._countScopedStatus('queued', { scope: effectiveScope, hostConversationId: filterConvId }),
      global_active_count: this._activeCount(),
      global_queued_count: this._queuedCount(),
      ...(threads !== undefined ? { threads } : {}),
      ...(batches !== undefined ? { batches } : {}),
      ...(conversations !== undefined ? { conversations } : {}),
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
