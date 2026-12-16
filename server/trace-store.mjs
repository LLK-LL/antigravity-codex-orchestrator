import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { joinTextParts, normalizeCodexEvent, truncateText } from './event-normalizer.mjs';

const LIVE_BUFFER_MAX_CHARS = 65536;

export function toFileUri(absPath) {
  if (!absPath || typeof absPath !== 'string') return null;
  try {
    return pathToFileURL(path.resolve(absPath)).href;
  } catch {
    return null;
  }
}

function clipText(value, maxChars, { keepTail = false } = {}) {
  const str = typeof value === 'string' ? value : '';
  const fullLength = str.length;
  if (!maxChars || fullLength <= maxChars) {
    return { text: str, truncated: false, full_length: fullLength };
  }
  const sliced = keepTail
    ? `[...truncated ${fullLength - maxChars} chars...]\n${str.slice(-maxChars)}`
    : `${str.slice(0, maxChars)}\n... [truncated ${fullLength - maxChars} chars]`;
  return { text: sliced, truncated: true, full_length: fullLength };
}

function appendBounded(existing, chunk, maxChars = LIVE_BUFFER_MAX_CHARS, { keepTail = false } = {}) {
  const combined = (existing || '') + (chunk || '');
  if (combined.length <= maxChars) return combined;
  if (keepTail) {
    return combined.slice(-maxChars);
  }
  return `${combined.slice(0, maxChars - 32)}\n...[live buffer capped]`;
}

function formatTimestampDir(isoStr) {
  const d = new Date(isoStr);
  const pad = (n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const m = pad(d.getUTCMonth() + 1);
  const day = pad(d.getUTCDate());
  const hh = pad(d.getUTCHours());
  const mm = pad(d.getUTCMinutes());
  const ss = pad(d.getUTCSeconds());
  return `${y}${m}${day}-${hh}${mm}${ss}`;
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function safeReadLines(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return [];
  return raw.split(/\r?\n/).filter(Boolean);
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function renderMarkdownTableRow(cells) {
  return `| ${cells.map((c) => String(c ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`;
}

export class TraceStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.runsDir = path.join(stateDir, 'runs');
    this.batchesDir = path.join(stateDir, 'batches');
    this.indexPath = path.join(stateDir, 'index.jsonl');
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(this.batchesDir, { recursive: true });
  }

  saveBatchMeta(batchMeta) {
    if (!batchMeta || !batchMeta.batch_id) return;
    fs.mkdirSync(this.batchesDir, { recursive: true });
    const target = path.join(this.batchesDir, `${batchMeta.batch_id}.json`);
    const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    const content = JSON.stringify(batchMeta, null, 2);
    try {
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, target);
    } catch {
      try {
        if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      fs.writeFileSync(target, content, 'utf8');
    }
  }

  getBatchMeta(batchId) {
    if (!batchId) return null;
    return safeReadJson(path.join(this.batchesDir, `${batchId}.json`));
  }

  _matchesConversationScope(recConvId, { scope = 'all', hostConversationId = null } = {}) {
    const cleanRec = recConvId || null;
    if (scope === 'current') {
      return Boolean(hostConversationId && cleanRec === hostConversationId);
    }
    if (scope === 'all' && hostConversationId) {
      if (hostConversationId === '__legacy__') return !cleanRec;
      return cleanRec === hostConversationId;
    }
    return true;
  }

  listBatchSummaries(activeJobsMap = null, { limit = 30, scope = 'all', hostConversationId = null } = {}) {
    if (!fs.existsSync(this.batchesDir)) return [];
    let files = [];
    try {
      files = fs.readdirSync(this.batchesDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }

    const indexByJob = new Map();
    for (const rec of this._readAllIndexRecords()) {
      if (rec?.job_id) indexByJob.set(rec.job_id, rec);
    }

    const batches = [];
    for (const file of files) {
      const meta = safeReadJson(path.join(this.batchesDir, file));
      if (!meta || !meta.batch_id) continue;
      const rawWorkers = Array.isArray(meta.workers) ? meta.workers : [];
      let inferredConvId = meta.host_conversation_id || null;
      if (!inferredConvId) {
        for (const w of rawWorkers) {
          const mem = activeJobsMap?.get?.(w.job_id);
          const disk = indexByJob.get(w.job_id);
          inferredConvId = mem?.host_conversation_id || disk?.host_conversation_id || null;
          if (inferredConvId) break;
        }
      }
      if (!this._matchesConversationScope(inferredConvId, { scope, hostConversationId })) {
        continue;
      }

      const workers = rawWorkers.map((w, idx) => {
        const mem = activeJobsMap?.get?.(w.job_id);
        const disk = indexByJob.get(w.job_id);
        const status = mem?.status || disk?.status || w.status || 'unknown';
        const workerIndex = Number.isInteger(w.worker_index)
          ? w.worker_index
          : Number.isInteger(mem?.worker_index)
            ? mem.worker_index
            : Number.isInteger(disk?.worker_index)
              ? disk.worker_index
              : idx;
        return {
          ...w,
          worker_index: workerIndex,
          status,
          thread_id: mem?.thread_id || disk?.thread_id || w.thread_id || null,
          goal: truncateText(mem?.runCtx?.meta?.goal || disk?.goal || w.goal || '', 200),
          started_at: mem?.started_at || disk?.started_at || w.started_at || null,
          ended_at: mem?.ended_at ?? disk?.ended_at ?? null,
          duration_ms: mem?.duration_ms ?? disk?.duration_ms ?? null,
          command_count: mem?.runCtx?.liveStats?.command_count ?? disk?.command_count ?? 0,
          file_change_count: mem?.runCtx?.liveStats?.file_change_count ?? disk?.file_change_count ?? 0,
          error_count: mem?.runCtx?.liveStats?.error_count ?? disk?.error_count ?? 0,
          out_of_scope_count: mem?.host_facts?.out_of_scope_edits?.length ?? disk?.out_of_scope_count ?? 0,
          has_patch: mem ? Boolean(mem.host_facts?.diff_stat || disk?.has_patch) : Boolean(disk?.has_patch),
          handback_status: mem?.handback?.status || disk?.handback_status || null,
          handback_summary: truncateText(mem?.handback?.summary || disk?.handback_summary || '', 260),
          usage: mem?.execution_audit?.usage || mem?.runCtx?.liveStats?.usage || disk?.usage || null,
          pressure_level: mem?.context_metrics?.pressure_level || disk?.pressure_level || null,
          live_progress:
            status === 'running' && mem?.runCtx
              ? {
                  events_so_far: mem.runCtx.seqCounter,
                  command_count: mem.runCtx.liveStats.command_count,
                  file_change_count: mem.runCtx.liveStats.file_change_count,
                  error_count: mem.runCtx.liveStats.error_count,
                  latest_summary: mem.runCtx.liveStats.latest_summary,
                  latest_snippet: mem.runCtx.liveStats.latest_snippet || '',
                }
              : null,
        };
      });

      const counts = { total: workers.length, completed: 0, running: 0, queued: 0, failed: 0, cancelled: 0, skipped: 0 };
      for (const w of workers) {
        if (w.status === 'completed') counts.completed += 1;
        else if (w.status === 'running') counts.running += 1;
        else if (w.status === 'queued') counts.queued += 1;
        else if (w.status === 'cancelled') counts.cancelled += 1;
        else if (w.status === 'skipped') counts.skipped += 1;
        else if (w.status === 'failed') counts.failed += 1;
      }

      let status = 'completed';
      if (counts.running > 0 || counts.queued > 0) status = 'running';
      else if (counts.cancelled === counts.total && counts.total > 0) status = 'cancelled';
      else if ((counts.failed > 0 || counts.cancelled > 0 || counts.skipped > 0) && counts.completed > 0) status = 'partial_failed';
      else if (counts.failed > 0 || counts.skipped > 0 || counts.cancelled > 0) status = 'failed';

      batches.push({
        batch_id: meta.batch_id,
        title: meta.title || meta.batch_id,
        cwd: meta.cwd || null,
        host_conversation_id: inferredConvId,
        host_conversation_title: meta.host_conversation_title || null,
        created_at: meta.created_at || null,
        status,
        counts,
        workers,
      });
    }

    batches.sort((a, b) => {
      const aAct = a.status === 'running' ? 1 : 0;
      const bAct = b.status === 'running' ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return (b.created_at || '').localeCompare(a.created_at || '');
    });
    return batches.slice(0, Math.max(1, limit));
  }

  _appendIndexRecord(record) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.appendFileSync(this.indexPath, JSON.stringify(record) + '\n', 'utf8');
  }

  _readAllIndexRecords() {
    const lines = safeReadLines(this.indexPath);
    const byJobId = new Map();
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (rec && rec.job_id) {
          byJobId.set(rec.job_id, rec);
        }
      } catch {
        // skip corrupt line
      }
    }
    return Array.from(byJobId.values()).sort((a, b) => {
      return (b.started_at || '').localeCompare(a.started_at || '');
    });
  }

  resolveRunDir(jobId) {
    const records = this._readAllIndexRecords();
    const hit = records.find((r) => r.job_id === jobId);
    if (hit && hit.run_dir && fs.existsSync(hit.run_dir)) {
      return hit.run_dir;
    }
    if (fs.existsSync(this.runsDir)) {
      const entries = fs.readdirSync(this.runsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.endsWith(`_${jobId}`)) {
          return path.join(this.runsDir, entry.name);
        }
      }
    }
    return null;
  }

  initRun(meta, promptText) {
    const startedAt = meta.started_at || new Date().toISOString();
    const dirName = `${formatTimestampDir(startedAt)}_${meta.job_id}`;
    const runDir = path.join(this.runsDir, dirName);
    fs.mkdirSync(runDir, { recursive: true });

    const files = {
      runDir,
      promptPath: path.join(runDir, 'prompt.md'),
      metaPath: path.join(runDir, 'meta.json'),
      rawEventsPath: path.join(runDir, 'raw_events.jsonl'),
      timelinePath: path.join(runDir, 'timeline.jsonl'),
      handbackPath: path.join(runDir, 'handback.json'),
      patchPath: path.join(runDir, 'changes.patch'),
      traceMdPath: path.join(runDir, 'trace.md'),
      stderrPath: path.join(runDir, 'stderr.log'),
      lastMessagePath: path.join(runDir, 'last_message.json'),
    };

    fs.writeFileSync(files.promptPath, promptText || '', 'utf8');
    fs.writeFileSync(files.rawEventsPath, '', 'utf8');
    fs.writeFileSync(files.timelinePath, '', 'utf8');
    fs.writeFileSync(files.stderrPath, '', 'utf8');

    const fullMeta = {
      ...meta,
      server_pid: meta.server_pid ?? process.pid,
      started_at: startedAt,
      run_dir: runDir,
      artifacts: {
        trace_md: files.traceMdPath,
        prompt_md: files.promptPath,
        timeline_jsonl: files.timelinePath,
        raw_events_jsonl: files.rawEventsPath,
        handback_json: files.handbackPath,
        changes_patch: files.patchPath,
        stderr_log: files.stderrPath,
      },
    };

    fs.writeFileSync(files.metaPath, JSON.stringify(fullMeta, null, 2), 'utf8');
    this._appendIndexRecord({
      job_id: fullMeta.job_id,
      thread_id: fullMeta.thread_id || null,
      parent_job_id: fullMeta.parent_job_id || null,
      host_conversation_id: fullMeta.host_conversation_id || null,
      host_conversation_title: fullMeta.host_conversation_title || null,
      batch_id: fullMeta.batch_id || null,
      batch_title: fullMeta.batch_title || null,
      role: fullMeta.role || 'worker',
      worker_name: fullMeta.worker_name || null,
      worker_index: Number.isInteger(fullMeta.worker_index) ? fullMeta.worker_index : null,
      depends_on: fullMeta.depends_on || [],
      turn_number: fullMeta.turn_number || 1,
      action: fullMeta.action || 'run',
      goal: truncateText(fullMeta.goal || '', 200),
      cwd: fullMeta.cwd,
      workspace_mode: fullMeta.workspace_mode,
      server_pid: fullMeta.server_pid,
      status: fullMeta.status || 'running',
      started_at: startedAt,
      ended_at: null,
      run_dir: runDir,
      trace_md_path: files.traceMdPath,
    });

    return {
      meta: fullMeta,
      files,
      seqCounter: 0,
      rawLineCounter: 0,
      timelineEvents: [],
      liveBuffers: new Map(),
      liveRev: 0,
      liveStats: {
        command_count: 0,
        file_change_count: 0,
        error_count: 0,
        latest_summary: 'Starting...',
        latest_snippet: '',
        thread_id: fullMeta.thread_id || null,
        usage: null,
      },
    };
  }

  applyLiveDelta(runCtx, { kind, itemId, delta, timestamp } = {}) {
    if (!runCtx || !delta) return;
    const key = itemId || 'live_default';
    let entry = runCtx.liveBuffers.get(key);
    if (!entry) {
      entry = {
        item_id: key,
        kind: kind === 'reasoning_summary' || kind === 'reasoning_raw'
          ? 'reasoning'
          : kind === 'command_output'
            ? 'command'
            : kind === 'file_change_output'
              ? 'file_change'
              : 'agent_message',
        phase: 'streaming',
        summary_text: '',
        raw_text: '',
        text: '',
        command: '',
        output: '',
        files: [],
        updated_at: timestamp || new Date().toISOString(),
      };
      runCtx.liveBuffers.set(key, entry);
    }

    entry.updated_at = timestamp || new Date().toISOString();
    if (kind === 'reasoning_summary') {
      entry.kind = 'reasoning';
      entry.summary_text = appendBounded(entry.summary_text, delta);
      runCtx.liveStats.latest_snippet = truncateText(entry.summary_text, 220);
    } else if (kind === 'reasoning_raw') {
      entry.kind = 'reasoning';
      entry.raw_text = appendBounded(entry.raw_text, delta);
    } else if (kind === 'agent_message') {
      entry.kind = 'agent_message';
      entry.text = appendBounded(entry.text, delta);
      runCtx.liveStats.latest_snippet = truncateText(entry.text, 220);
    } else if (kind === 'command_output') {
      entry.kind = 'command';
      entry.output = appendBounded(entry.output, delta, LIVE_BUFFER_MAX_CHARS, { keepTail: true });
    } else if (kind === 'file_change_output') {
      entry.kind = 'file_change';
      entry.output = appendBounded(entry.output, delta, LIVE_BUFFER_MAX_CHARS, { keepTail: true });
    }

    runCtx.liveRev = (runCtx.liveRev || 0) + 1;
  }

  appendRawEvent(runCtx, rawLineText, parsedObj) {
    runCtx.rawLineCounter += 1;
    const rawLine = runCtx.rawLineCounter;
    fs.appendFileSync(runCtx.files.rawEventsPath, rawLineText + '\n', 'utf8');

    runCtx.seqCounter += 1;
    const seq = runCtx.seqCounter;
    const normalized = normalizeCodexEvent(parsedObj, seq, rawLine);
    fs.appendFileSync(runCtx.files.timelinePath, JSON.stringify(normalized) + '\n', 'utf8');
    runCtx.timelineEvents.push(normalized);

    if (normalized.item_id) {
      if (normalized.phase === 'started') {
        const existing = runCtx.liveBuffers.get(normalized.item_id) || {
          item_id: normalized.item_id,
          summary_text: '',
          raw_text: '',
          text: '',
          output: '',
        };
        runCtx.liveBuffers.set(normalized.item_id, {
          ...existing,
          item_id: normalized.item_id,
          kind: normalized.category,
          phase: 'started',
          command: normalized.command || existing.command || '',
          files: normalized.files || existing.files || [],
          query: normalized.query || existing.query || '',
          server: normalized.server || existing.server || '',
          tool: normalized.tool || existing.tool || '',
          updated_at: normalized.timestamp,
        });
      } else if (normalized.phase === 'completed') {
        runCtx.liveBuffers.delete(normalized.item_id);
      }
    }
    runCtx.liveRev = (runCtx.liveRev || 0) + 1;

    if (normalized.thread_id) {
      const prevThreadId = runCtx.meta.thread_id;
      runCtx.liveStats.thread_id = normalized.thread_id;
      runCtx.meta.thread_id = normalized.thread_id;
      if (prevThreadId !== normalized.thread_id) {
        try {
          fs.writeFileSync(runCtx.files.metaPath, JSON.stringify(runCtx.meta, null, 2), 'utf8');
          this._appendIndexRecord({
            job_id: runCtx.meta.job_id,
            thread_id: normalized.thread_id,
            parent_job_id: runCtx.meta.parent_job_id || null,
            host_conversation_id: runCtx.meta.host_conversation_id || null,
            host_conversation_title: runCtx.meta.host_conversation_title || null,
            batch_id: runCtx.meta.batch_id || null,
            batch_title: runCtx.meta.batch_title || null,
            role: runCtx.meta.role || 'worker',
            worker_name: runCtx.meta.worker_name || null,
            worker_index: Number.isInteger(runCtx.meta.worker_index) ? runCtx.meta.worker_index : null,
            depends_on: runCtx.meta.depends_on || [],
            turn_number: runCtx.meta.turn_number || 1,
            action: runCtx.meta.action || 'run',
            goal: truncateText(runCtx.meta.goal || '', 200),
            cwd: runCtx.meta.cwd,
            workspace_mode: runCtx.meta.workspace_mode,
            status: runCtx.meta.status || 'running',
            started_at: runCtx.meta.started_at,
            ended_at: null,
            run_dir: runCtx.files.runDir,
            trace_md_path: runCtx.files.traceMdPath,
          });
        } catch {
          // ignore live persistence errors
        }
      }
    }
    if (normalized.category === 'command' && normalized.phase === 'completed') {
      runCtx.liveStats.command_count += 1;
    }
    if (normalized.category === 'file_change' && normalized.phase === 'completed') {
      runCtx.liveStats.file_change_count += 1;
    }
    if (normalized.category === 'error') {
      runCtx.liveStats.error_count += 1;
    }
    if (normalized.usage) {
      runCtx.liveStats.usage = normalized.usage;
    }
    if (normalized.summary) {
      runCtx.liveStats.latest_summary = normalized.summary;
    }
    if ((normalized.category === 'reasoning' || normalized.category === 'agent_message') && normalized.text_excerpt) {
      runCtx.liveStats.latest_snippet = truncateText(normalized.text_excerpt, 220);
    }

    return normalized;
  }

  appendStderr(runCtx, chunk) {
    if (!chunk) return;
    fs.appendFileSync(runCtx.files.stderrPath, chunk, 'utf8');
  }

  buildTraceMarkdown(runCtx, { meta, handback, hostFacts, hostAudit = null, timelineEvents }) {
    const lines = [
      `# Codex Execution Trace: ${meta.job_id}`,
      '',
      '## 1. Metadata',
      '| Field | Value |',
      '| --- | --- |',
      renderMarkdownTableRow(['Job ID', meta.job_id]),
      renderMarkdownTableRow(['Thread ID', meta.thread_id || '(none)']),
      renderMarkdownTableRow(['Action / Turn', `${meta.action || 'run'} (turn ${meta.turn_number || 1})`]),
      renderMarkdownTableRow(['Host Conversation', meta.host_conversation_id ? `${meta.host_conversation_id}${meta.host_conversation_title ? ` (${meta.host_conversation_title})` : ''}` : '(unscoped)']),
      renderMarkdownTableRow(['Parent Job ID', meta.parent_job_id || '(none)']),
      renderMarkdownTableRow(['Status', meta.status]),
      renderMarkdownTableRow(['Working Dir (`cwd`)', meta.cwd]),
      renderMarkdownTableRow(['Workspace Mode', meta.workspace_mode]),
      renderMarkdownTableRow(['Worktree Path', meta.worktree_path || '(none)']),
      renderMarkdownTableRow(['Model / Provider / Sandbox', `${meta.model || 'default'} / ${meta.provider || 'default'} / ${meta.sandbox || 'default'}`]),
      renderMarkdownTableRow(['Backend / Lean Mode', `${meta.backend || 'exec'} / ${meta.lean_mode === false ? 'false (heavy)' : 'true (lean)'}`]),
      renderMarkdownTableRow(['Started At', meta.started_at]),
      renderMarkdownTableRow(['Ended At', meta.ended_at || '(running)']),
      renderMarkdownTableRow(['Duration (ms)', meta.duration_ms ?? '(running)']),
      renderMarkdownTableRow(['Exit Code', meta.exit_code ?? '(running)']),
      renderMarkdownTableRow(['Token Usage', meta.usage ? JSON.stringify(meta.usage) : '(none)']),
      '',
      ...(meta.context_metrics
        ? [
            '## 1.5 Context & Token Efficiency',
            '| Metric | Value |',
            '| --- | --- |',
            renderMarkdownTableRow(['Pressure Level', `${meta.context_metrics.pressure_level} (${meta.context_metrics.recommendation})`]),
            renderMarkdownTableRow([
              'Turn Tokens (in / cached / uncached / out)',
              `${meta.context_metrics.turn_tokens.input_tokens} / ${meta.context_metrics.turn_tokens.cached_input_tokens} / ${meta.context_metrics.turn_tokens.uncached_input_tokens} / ${meta.context_metrics.turn_tokens.output_tokens}`,
            ]),
            renderMarkdownTableRow(['Cache Hit Ratio', `${(meta.context_metrics.turn_tokens.cache_hit_ratio * 100).toFixed(1)}%`]),
            renderMarkdownTableRow([
              'Antigravity Main-Context Saved',
              `${meta.context_metrics.main_context_savings.saved_bytes} bytes (${(meta.context_metrics.main_context_savings.compression_ratio * 100).toFixed(1)}% compressed)`,
            ]),
            '',
          ]
        : []),
      '## 2. Goal & Prompt',
      `- **Goal**: ${meta.goal || '(none)'}`,
      `- **Full Prompt**: [${path.basename(runCtx.files.promptPath)}](file:///${runCtx.files.promptPath.replace(/\\/g, '/')})`,
      '',
    ];

    if (hostFacts?.out_of_scope_edits?.length > 0) {
      lines.push(
        '## ⚠️ OUT-OF-SCOPE EDITS DETECTED (Host-Verified)',
        '',
        ...hostFacts.out_of_scope_edits.map((e) => `- \`${e.path}\`: ${e.reason}`),
        '',
      );
    }

    lines.push('## 3. Chronological Execution Timeline');
    if (timelineEvents.length === 0) {
      lines.push('_No events recorded._', '');
    } else {
      for (const ev of timelineEvents) {
        lines.push(`### #${ev.seq} [${ev.category}${ev.phase ? `/${ev.phase}` : ''}] (${ev.timestamp})`);
        lines.push(`- **Summary**: ${ev.summary}`);
        if (ev.category === 'reasoning' && ev.text_excerpt) {
          lines.push('', '```text', ev.text_excerpt, '```');
        } else if (ev.category === 'command') {
          lines.push(`- **Command**: \`${ev.command}\``);
          if (ev.exit_code !== null && ev.exit_code !== undefined) {
            lines.push(`- **Exit Code**: \`${ev.exit_code}\``);
          }
          if (ev.output_excerpt) {
            lines.push('', '```text', ev.output_excerpt, '```');
          }
        } else if (ev.category === 'file_change' && Array.isArray(ev.files)) {
          for (const f of ev.files) {
            lines.push(`- File \`${f.kind}\`: \`${f.path}\``);
          }
        } else if (ev.category === 'agent_message' && ev.text_excerpt) {
          lines.push('', '```text', ev.text_excerpt, '```');
        } else if (ev.category === 'error' && ev.detail) {
          lines.push('', '```text', ev.detail, '```');
        }
        lines.push('');
      }
    }

    if (handback) {
      lines.push('## 4. Structured Handback');
      lines.push(`- **Handback Status**: \`${handback.status}\``);
      const errCategory = handback.error_category || meta?.error_category;
      const errDetail = handback.error || meta?.last_error;
      if (errCategory) {
        lines.push(`- **Error Category**: \`${errCategory}\`${handback.fast_failed || meta?.fast_failed ? ' (fast-failed)' : ''}`);
      }
      if (errDetail) {
        lines.push(`- **Last Error**: ${errDetail}`);
      }
      lines.push(`- **Summary**: ${handback.summary}`);
      if (handback.replan_trigger_hit) {
        lines.push(`- **Re-plan Trigger Hit**: ${handback.replan_trigger_hit}`);
      }
      if (Array.isArray(handback.verification) && handback.verification.length > 0) {
        lines.push('', '### Verification Results', '| Command | Exit Code | Summary |', '| --- | --- | --- |');
        for (const v of handback.verification) {
          lines.push(renderMarkdownTableRow([`\`${v.command}\``, v.exit_code, v.summary]));
        }
      }
      if (Array.isArray(handback.questions_for_orchestrator) && handback.questions_for_orchestrator.length > 0) {
        lines.push('', '### Questions for Orchestrator', ...handback.questions_for_orchestrator.map((q) => `- ${q}`));
      }
      if (Array.isArray(handback.pitfalls_discovered) && handback.pitfalls_discovered.length > 0) {
        lines.push('', '### Pitfalls Discovered', ...handback.pitfalls_discovered.map((p) => `- ${p}`));
      }
      lines.push('');
    }

    if (hostFacts) {
      lines.push('## 5. Host-Verified Git Facts');
      lines.push(`- **Patch File**: [${path.basename(runCtx.files.patchPath)}](file:///${runCtx.files.patchPath.replace(/\\/g, '/')})`);
      if (hostFacts.diff_stat) {
        lines.push('', '```text', hostFacts.diff_stat, '```');
      } else {
        lines.push('- No working tree changes detected.');
      }
      if (hostAudit?.flags?.length > 0) {
        lines.push('', '### Host Audit Flags (0-Token Check)');
        for (const f of hostAudit.flags) {
          lines.push(`- **[${String(f.severity || 'warning').toUpperCase()}] \`${f.code}\`**: ${f.detail}`);
        }
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  finalizeRun(runCtx, { meta, handback, hostFacts, hostAudit = null, patchText = '' }) {
    const hasChanges = Boolean(
      (Array.isArray(hostFacts?.changed_files) && hostFacts.changed_files.length > 0) ||
        (patchText && patchText.trim().length > 0),
    );
    const reviewState = {
      gate_mode: hostAudit?.gate_mode || 'lean',
      has_changes: hasChanges,
      diff_inspected: hostAudit ? Boolean(hostAudit.diff_inspected) : !hasChanges,
      diff_inspected_via: hostAudit?.diff_inspected_via || (hasChanges ? null : 'no_changes'),
      diff_inspected_at: null,
      blocking_flags: Array.isArray(hostAudit?.blocking_flags) ? hostAudit.blocking_flags : [],
      warning_flags: Array.isArray(hostAudit?.warning_flags) ? hostAudit.warning_flags : [],
      integrated: false,
      cleaned_up: false,
      review_note: null,
      waived_flags: [],
      waive_reason: null,
    };
    const finalMeta = {
      ...runCtx.meta,
      ...meta,
      review_state: reviewState,
    };
    fs.writeFileSync(runCtx.files.metaPath, JSON.stringify(finalMeta, null, 2), 'utf8');
    fs.writeFileSync(
      runCtx.files.handbackPath,
      JSON.stringify({ handback: handback || null, host_facts: hostFacts || null, host_audit: hostAudit || null }, null, 2),
      'utf8',
    );
    fs.writeFileSync(runCtx.files.patchPath, patchText || '', 'utf8');

    const md = this.buildTraceMarkdown(runCtx, {
      meta: finalMeta,
      handback,
      hostFacts,
      hostAudit,
      timelineEvents: runCtx.timelineEvents,
    });
    fs.writeFileSync(runCtx.files.traceMdPath, md, 'utf8');

    this._appendIndexRecord({
      job_id: finalMeta.job_id,
      thread_id: finalMeta.thread_id || null,
      parent_job_id: finalMeta.parent_job_id || null,
      host_conversation_id: finalMeta.host_conversation_id || null,
      host_conversation_title: finalMeta.host_conversation_title || null,
      batch_id: finalMeta.batch_id || null,
      batch_title: finalMeta.batch_title || null,
      role: finalMeta.role || 'worker',
      worker_name: finalMeta.worker_name || null,
      worker_index: Number.isInteger(finalMeta.worker_index) ? finalMeta.worker_index : null,
      depends_on: finalMeta.depends_on || [],
      turn_number: finalMeta.turn_number || 1,
      action: finalMeta.action || 'run',
      goal: truncateText(finalMeta.goal || '', 200),
      cwd: finalMeta.cwd,
      workspace_mode: finalMeta.workspace_mode,
      server_pid: finalMeta.server_pid ?? process.pid,
      pid: finalMeta.pid ?? null,
      status: finalMeta.status,
      handback_status: handback?.status || null,
      handback_summary: truncateText(handback?.summary || '', 260),
      started_at: finalMeta.started_at,
      ended_at: finalMeta.ended_at,
      duration_ms: finalMeta.duration_ms,
      exit_code: finalMeta.exit_code,
      backend: finalMeta.backend || 'exec',
      lean_mode: finalMeta.lean_mode !== false,
      provider: finalMeta.provider || null,
      model: finalMeta.model || null,
      usage: finalMeta.usage || null,
      pressure_level: finalMeta.context_metrics?.pressure_level || null,
      command_count: runCtx.liveStats.command_count,
      file_change_count: runCtx.liveStats.file_change_count,
      error_count: runCtx.liveStats.error_count,
      ...(finalMeta.error_category ? { error_category: finalMeta.error_category } : {}),
      ...(finalMeta.last_error ? { last_error: truncateText(finalMeta.last_error, 300) } : {}),
      ...(finalMeta.fast_failed ? { fast_failed: true } : {}),
      has_patch: Boolean(patchText && patchText.trim().length > 0),
      has_changes: hasChanges,
      diff_inspected: reviewState.diff_inspected,
      blocking_flag_count: reviewState.blocking_flags.length,
      warning_flag_count: reviewState.warning_flags.length,
      integrated: false,
      cleaned_up: false,
      out_of_scope_count: hostFacts?.out_of_scope_edits?.length || 0,
      run_dir: runCtx.files.runDir,
      trace_md_path: runCtx.files.traceMdPath,
    });

    if (finalMeta.batch_id) {
      this.updateBatchWorkerStatus(finalMeta.batch_id, finalMeta.job_id, finalMeta.status, {
        ended_at: finalMeta.ended_at,
        thread_id: finalMeta.thread_id || null,
      });
    }
  }

  recordReviewUpdate(jobId, patchObj = {}) {
    if (!jobId) return null;
    const runDir = this.resolveRunDir(jobId);
    if (!runDir) return null;
    const metaPath = path.join(runDir, 'meta.json');
    const meta = safeReadJson(metaPath);
    if (!meta) return null;

    const prevState = meta.review_state && typeof meta.review_state === 'object' ? meta.review_state : {};
    const nextState = {
      ...prevState,
      ...patchObj,
    };
    meta.review_state = nextState;

    const tmpPath = `${metaPath}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    const metaContent = JSON.stringify(meta, null, 2);
    try {
      fs.writeFileSync(tmpPath, metaContent, 'utf8');
      fs.renameSync(tmpPath, metaPath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      fs.writeFileSync(metaPath, metaContent, 'utf8');
    }

    const existingIndex = this._readAllIndexRecords().find((r) => r.job_id === jobId) || {};
    this._appendIndexRecord({
      ...existingIndex,
      job_id: meta.job_id,
      thread_id: meta.thread_id ?? existingIndex.thread_id ?? null,
      host_conversation_id: meta.host_conversation_id ?? existingIndex.host_conversation_id ?? null,
      batch_id: meta.batch_id ?? existingIndex.batch_id ?? null,
      role: meta.role ?? existingIndex.role ?? 'worker',
      cwd: meta.cwd ?? existingIndex.cwd,
      workspace_mode: meta.workspace_mode ?? existingIndex.workspace_mode,
      status: meta.status ?? existingIndex.status,
      started_at: meta.started_at ?? existingIndex.started_at,
      ended_at: meta.ended_at ?? existingIndex.ended_at,
      has_changes: nextState.has_changes ?? existingIndex.has_changes ?? false,
      diff_inspected: nextState.diff_inspected ?? existingIndex.diff_inspected ?? false,
      blocking_flag_count: Array.isArray(nextState.blocking_flags)
        ? nextState.blocking_flags.length
        : existingIndex.blocking_flag_count ?? 0,
      warning_flag_count: Array.isArray(nextState.warning_flags)
        ? nextState.warning_flags.length
        : existingIndex.warning_flag_count ?? 0,
      integrated: nextState.integrated ?? existingIndex.integrated ?? false,
      cleaned_up: nextState.cleaned_up ?? existingIndex.cleaned_up ?? false,
      run_dir: runDir,
      trace_md_path: path.join(runDir, 'trace.md'),
    });

    if (patchObj.review_note) {
      try {
        const traceMdPath = path.join(runDir, 'trace.md');
        if (fs.existsSync(traceMdPath)) {
          const signoffLines = [
            '',
            '## 6. Orchestrator Review & Integration Sign-Off',
            `- **Reviewed At**: ${patchObj.reviewed_at || new Date().toISOString()}`,
            `- **Review Note**: ${String(patchObj.review_note).trim()}`,
          ];
          if (Array.isArray(patchObj.waived_flags) && patchObj.waived_flags.length > 0) {
            signoffLines.push(`- **Waived Flags**: ${patchObj.waived_flags.join(', ')} (${patchObj.waive_reason || 'no reason'})`);
          }
          if (patchObj.reviewer_job_id) {
            signoffLines.push(`- **Independent Reviewer Job**: \`${patchObj.reviewer_job_id}\``);
          }
          signoffLines.push('');
          fs.appendFileSync(traceMdPath, signoffLines.join('\n'), 'utf8');
        }
      } catch {
        // ignore trace.md append errors
      }
    }

    return nextState;
  }

  updateRunMeta(runCtx, patch = {}, { appendIndex = false } = {}) {
    if (!runCtx?.files?.metaPath) return null;
    Object.assign(runCtx.meta, patch);
    try {
      fs.writeFileSync(runCtx.files.metaPath, JSON.stringify(runCtx.meta, null, 2), 'utf8');
    } catch {
      // ignore meta write errors
    }
    if (appendIndex) {
      try {
        this._appendIndexRecord({
          job_id: runCtx.meta.job_id,
          thread_id: runCtx.meta.thread_id || null,
          parent_job_id: runCtx.meta.parent_job_id || null,
          host_conversation_id: runCtx.meta.host_conversation_id || null,
          host_conversation_title: runCtx.meta.host_conversation_title || null,
          batch_id: runCtx.meta.batch_id || null,
          batch_title: runCtx.meta.batch_title || null,
          role: runCtx.meta.role || 'worker',
          worker_name: runCtx.meta.worker_name || null,
          worker_index: Number.isInteger(runCtx.meta.worker_index) ? runCtx.meta.worker_index : null,
          depends_on: runCtx.meta.depends_on || [],
          turn_number: runCtx.meta.turn_number || 1,
          action: runCtx.meta.action || 'run',
          goal: truncateText(runCtx.meta.goal || '', 200),
          cwd: runCtx.meta.cwd,
          workspace_mode: runCtx.meta.workspace_mode,
          worktree_path: runCtx.meta.worktree_path || null,
          branch_name: runCtx.meta.branch_name || null,
          base_mode: runCtx.meta.base_mode || null,
          base_commit: runCtx.meta.base_commit || null,
          dirty_snapshot_commit: runCtx.meta.dirty_snapshot_commit || null,
          server_pid: runCtx.meta.server_pid ?? process.pid,
          pid: runCtx.meta.pid ?? null,
          status: runCtx.meta.status || 'running',
          started_at: runCtx.meta.started_at,
          ended_at: runCtx.meta.ended_at ?? null,
          run_dir: runCtx.files.runDir,
          trace_md_path: runCtx.files.traceMdPath,
        });
      } catch {
        // ignore index append errors
      }
    }
    return runCtx.meta;
  }

  updateBatchWorkerStatus(batchId, jobId, status, extra = {}) {
    if (!batchId || !jobId) return;
    try {
      const batch = this.getBatchMeta(batchId);
      if (!batch || !Array.isArray(batch.workers)) return;
      let changed = false;
      const workers = batch.workers.map((w) => {
        if (w.job_id !== jobId) return w;
        changed = true;
        return {
          ...w,
          status,
          ...extra,
        };
      });
      if (!changed) return;

      let running = 0;
      let queued = 0;
      let completed = 0;
      let cancelled = 0;
      let failed = 0;
      let skipped = 0;
      for (const w of workers) {
        if (w.status === 'completed') completed += 1;
        else if (w.status === 'running') running += 1;
        else if (w.status === 'queued') queued += 1;
        else if (w.status === 'cancelled') cancelled += 1;
        else if (w.status === 'skipped') skipped += 1;
        else if (w.status === 'failed') failed += 1;
      }
      let batchStatus = 'completed';
      if (running > 0 || queued > 0) batchStatus = 'running';
      else if (cancelled === workers.length && workers.length > 0) batchStatus = 'cancelled';
      else if ((failed > 0 || cancelled > 0 || skipped > 0) && completed > 0) batchStatus = 'partial_failed';
      else if (failed > 0 || skipped > 0 || cancelled > 0) batchStatus = 'failed';

      this.saveBatchMeta({
        ...batch,
        status: batchStatus,
        updated_at: new Date().toISOString(),
        workers,
      });
    } catch {
      // ignore batch status sync errors
    }
  }

  reconcileOrphanedRun(jobId, { activeJobsMap = null, forceCancel = false, legacyStaleMs = 30000, reason = null } = {}) {
    if (!jobId) return { reconciled: false, status: null };
    const mem = activeJobsMap?.get?.(jobId) || null;
    if (mem && !['completed', 'failed', 'cancelled', 'skipped'].includes(mem.status)) {
      return { reconciled: false, status: mem.status };
    }

    const runDir = this.resolveRunDir(jobId);
    if (!runDir) return { reconciled: false, status: null };
    const metaPath = path.join(runDir, 'meta.json');
    const meta = safeReadJson(metaPath);
    if (!meta || ['completed', 'failed', 'cancelled', 'skipped'].includes(meta.status)) {
      return { reconciled: false, status: meta?.status || null };
    }

    let isOrphan = false;
    if (meta.server_pid !== undefined && meta.server_pid !== null) {
      const srvPid = Number(meta.server_pid);
      if (srvPid === process.pid) {
        isOrphan = true;
      } else if (isProcessAlive(srvPid)) {
        return { reconciled: false, status: meta.status, live_other_server: true };
      } else {
        isOrphan = true;
      }
    } else if (meta.pid !== undefined && meta.pid !== null) {
      isOrphan = !isProcessAlive(meta.pid);
    } else {
      let latestMtimeMs = 0;
      for (const rel of ['timeline.jsonl', 'raw_events.jsonl', 'meta.json']) {
        try {
          const fp = path.join(runDir, rel);
          if (fs.existsSync(fp)) {
            latestMtimeMs = Math.max(latestMtimeMs, fs.statSync(fp).mtimeMs);
          }
        } catch {
          // ignore stat error
        }
      }
      isOrphan = forceCancel === true || (latestMtimeMs > 0 && Date.now() - latestMtimeMs >= legacyStaleMs);
    }

    if (!isOrphan) {
      return { reconciled: false, status: meta.status };
    }

    const finalStatus = forceCancel ? 'cancelled' : 'failed';
    const exitCode = forceCancel ? 130 : 1;
    const endedAt = new Date().toISOString();
    const startMs = Date.parse(meta.started_at || '');
    const durationMs = Number.isFinite(startMs) ? Math.max(0, Date.parse(endedAt) - startMs) : 0;
    const summaryText =
      reason ||
      (forceCancel
        ? 'Cancelled orphaned job whose managing MCP server is no longer running.'
        : 'Orphaned job: managing MCP server exited before job completed.');

    const updatedMeta = {
      ...meta,
      status: finalStatus,
      ended_at: endedAt,
      duration_ms: durationMs,
      exit_code: exitCode,
      orphaned: true,
      error: summaryText,
    };

    try {
      fs.writeFileSync(metaPath, JSON.stringify(updatedMeta, null, 2), 'utf8');
    } catch {
      // ignore meta write error
    }

    const handbackPath = path.join(runDir, 'handback.json');
    if (!fs.existsSync(handbackPath)) {
      try {
        fs.writeFileSync(
          handbackPath,
          JSON.stringify(
            {
              handback: {
                status: finalStatus === 'cancelled' ? 'blocked' : 'failed',
                summary: summaryText,
                completed_steps: [],
                remaining_steps: [],
                files_changed: [],
                verification: [],
                replan_trigger_hit: null,
                questions_for_orchestrator: [],
                pitfalls_discovered: [],
              },
              host_facts: {
                is_git_repo: Boolean(meta.repo_root),
                head_commit: meta.base_commit || null,
                changed_files: [],
                diff_stat: '',
                out_of_scope_edits: [],
              },
            },
            null,
            2,
          ),
          'utf8',
        );
      } catch {
        // ignore handback write error
      }
    }

    try {
      this._appendIndexRecord({
        job_id: updatedMeta.job_id,
        thread_id: updatedMeta.thread_id || null,
        parent_job_id: updatedMeta.parent_job_id || null,
        host_conversation_id: updatedMeta.host_conversation_id || null,
        host_conversation_title: updatedMeta.host_conversation_title || null,
        batch_id: updatedMeta.batch_id || null,
        batch_title: updatedMeta.batch_title || null,
        role: updatedMeta.role || 'worker',
        worker_name: updatedMeta.worker_name || null,
        worker_index: Number.isInteger(updatedMeta.worker_index) ? updatedMeta.worker_index : null,
        depends_on: updatedMeta.depends_on || [],
        turn_number: updatedMeta.turn_number || 1,
        action: updatedMeta.action || 'run',
        goal: truncateText(updatedMeta.goal || '', 200),
        cwd: updatedMeta.cwd,
        workspace_mode: updatedMeta.workspace_mode,
        server_pid: updatedMeta.server_pid ?? null,
        pid: updatedMeta.pid ?? null,
        status: finalStatus,
        handback_status: finalStatus === 'cancelled' ? 'blocked' : 'failed',
        handback_summary: truncateText(summaryText, 260),
        started_at: updatedMeta.started_at,
        ended_at: endedAt,
        duration_ms: durationMs,
        exit_code: exitCode,
        orphaned: true,
        run_dir: runDir,
        trace_md_path: updatedMeta.artifacts?.trace_md || path.join(runDir, 'trace.md'),
      });
    } catch {
      // ignore index append error
    }

    if (updatedMeta.batch_id) {
      this.updateBatchWorkerStatus(updatedMeta.batch_id, jobId, finalStatus, { ended_at: endedAt });
    }

    return { reconciled: true, status: finalStatus, meta: updatedMeta };
  }

  reconcileAllOrphanedRuns({ activeJobsMap = null, legacyStaleMs = 30000 } = {}) {
    const records = this._readAllIndexRecords();
    const reconciled = [];
    for (const rec of records) {
      if (rec.status !== 'running' && rec.status !== 'queued') continue;
      const res = this.reconcileOrphanedRun(rec.job_id, { activeJobsMap, legacyStaleMs });
      if (res.reconciled) {
        reconciled.push(rec.job_id);
      }
    }
    return reconciled;
  }

  listHistory({ thread_id, cwd, status, since, limit = 20 } = {}) {
    let records = this._readAllIndexRecords();
    if (thread_id) {
      records = records.filter((r) => r.thread_id === thread_id);
    }
    if (cwd) {
      const normCwd = path.resolve(cwd).toLowerCase();
      records = records.filter((r) => r.cwd && path.resolve(r.cwd).toLowerCase() === normCwd);
    }
    if (status) {
      records = records.filter((r) => r.status === status);
    }
    if (since) {
      records = records.filter((r) => (r.started_at || '') >= since);
    }
    return records.slice(0, Math.max(1, limit));
  }

  getRunMeta(jobId) {
    const runDir = this.resolveRunDir(jobId);
    if (!runDir) return null;
    return safeReadJson(path.join(runDir, 'meta.json'));
  }

  getTimeline({ job_id, thread_id, categories = [], since_seq = 0, limit = 50 } = {}) {
    const targetRuns = [];
    if (job_id) {
      const meta = this.getRunMeta(job_id);
      if (!meta) throw new Error(`Unknown job_id: ${job_id}`);
      targetRuns.push(meta);
    } else if (thread_id) {
      const history = this.listHistory({ thread_id, limit: 200 }).reverse(); // chronological
      for (const rec of history) {
        const meta = safeReadJson(path.join(rec.run_dir, 'meta.json'));
        if (meta) targetRuns.push(meta);
      }
      if (targetRuns.length === 0) {
        throw new Error(`No runs found for thread_id: ${thread_id}`);
      }
    } else {
      throw new Error('Either job_id or thread_id is required for timeline');
    }

    const catSet = Array.isArray(categories) && categories.length > 0 ? new Set(categories) : null;
    const events = [];

    for (const meta of targetRuns) {
      const tlPath = path.join(meta.run_dir, 'timeline.jsonl');
      const lines = safeReadLines(tlPath);
      for (const line of lines) {
        try {
          const ev = JSON.parse(line);
          if (job_id && ev.seq <= since_seq) continue;
          if (catSet && !catSet.has(ev.category)) continue;
          events.push({
            job_id: meta.job_id,
            turn_number: meta.turn_number || 1,
            ...ev,
          });
        } catch {
          // skip
        }
      }
    }

    const total = events.length;
    return {
      total,
      returned: Math.min(total, limit),
      events: events.slice(0, Math.max(1, limit)),
    };
  }

  getEventDetail(jobId, { seq, raw_line } = {}) {
    const runDir = this.resolveRunDir(jobId);
    if (!runDir) throw new Error(`Unknown job_id: ${jobId}`);

    let normalized = null;
    const tlLines = safeReadLines(path.join(runDir, 'timeline.jsonl'));
    for (const line of tlLines) {
      try {
        const ev = JSON.parse(line);
        if ((seq !== undefined && ev.seq === seq) || (raw_line !== undefined && ev.raw_line === raw_line)) {
          normalized = ev;
          break;
        }
      } catch {
        // skip
      }
    }

    const targetRawLine = raw_line ?? normalized?.raw_line;
    let rawEvent = null;
    if (targetRawLine !== undefined && targetRawLine !== null) {
      const rawLines = safeReadLines(path.join(runDir, 'raw_events.jsonl'));
      const rawText = rawLines[targetRawLine - 1];
      if (rawText !== undefined) {
        try {
          rawEvent = JSON.parse(rawText);
        } catch {
          rawEvent = rawText;
        }
      }
    }

    if (!normalized && rawEvent === null) {
      throw new Error(`Event not found in ${jobId} for seq=${seq ?? 'none'}, raw_line=${raw_line ?? 'none'}`);
    }

    return {
      job_id: jobId,
      normalized,
      raw_event: rawEvent,
    };
  }

  searchTraces({ query, regex = false, scope = 'all', job_id, thread_id, categories = [], limit = 30 } = {}) {
    if (!query) throw new Error('query is required for search');
    const matcher = regex ? new RegExp(query, 'i') : null;
    const needle = String(query).toLowerCase();
    const matchesText = (text) => {
      if (!text) return false;
      return matcher ? matcher.test(text) : text.toLowerCase().includes(needle);
    };

    let runs = [];
    if (job_id) {
      const meta = this.getRunMeta(job_id);
      if (meta) runs.push(meta);
    } else {
      const history = this.listHistory({ thread_id, limit: 200 });
      for (const rec of history) {
        const meta = safeReadJson(path.join(rec.run_dir, 'meta.json'));
        if (meta) runs.push(meta);
      }
    }

    const catSet = Array.isArray(categories) && categories.length > 0 ? new Set(categories) : null;
    const hits = [];

    for (const meta of runs) {
      if (hits.length >= limit) break;
      const runDir = meta.run_dir;
      const traceMdPath = path.join(runDir, 'trace.md');

      if (scope === 'all' || scope === 'prompt') {
        const pPath = path.join(runDir, 'prompt.md');
        if (fs.existsSync(pPath)) {
          const promptText = fs.readFileSync(pPath, 'utf8');
          if (matchesText(promptText)) {
            hits.push({
              job_id: meta.job_id,
              thread_id: meta.thread_id || null,
              source: 'prompt.md',
              seq: null,
              category: 'prompt',
              snippet: truncateText(promptText, 240),
              trace_md_path: traceMdPath,
            });
          }
        }
      }

      if (hits.length >= limit) break;

      if (scope === 'all' || scope === 'timeline' || scope === 'raw') {
        const tlLines = safeReadLines(path.join(runDir, 'timeline.jsonl'));
        const rawLines = scope === 'raw' || scope === 'all' ? safeReadLines(path.join(runDir, 'raw_events.jsonl')) : [];
        for (const line of tlLines) {
          if (hits.length >= limit) break;
          try {
            const ev = JSON.parse(line);
            if (catSet && !catSet.has(ev.category)) continue;
            const rawText = ev.raw_line ? (rawLines[ev.raw_line - 1] || '') : '';
            const hitInTimeline = (scope === 'all' || scope === 'timeline') && matchesText(line);
            const hitInRaw = (scope === 'all' || scope === 'raw') && matchesText(rawText);
            if (hitInTimeline || hitInRaw) {
              hits.push({
                job_id: meta.job_id,
                thread_id: meta.thread_id || null,
                source: hitInTimeline ? 'timeline.jsonl' : 'raw_events.jsonl',
                seq: ev.seq,
                raw_line: ev.raw_line,
                category: ev.category,
                snippet: ev.summary || truncateText(rawText, 240),
                trace_md_path: traceMdPath,
              });
            }
          } catch {
            // skip
          }
        }
      }

      if (hits.length >= limit) break;

      if (scope === 'all' || scope === 'handback') {
        const hPath = path.join(runDir, 'handback.json');
        if (fs.existsSync(hPath)) {
          const hText = fs.readFileSync(hPath, 'utf8');
          if (matchesText(hText)) {
            hits.push({
              job_id: meta.job_id,
              thread_id: meta.thread_id || null,
              source: 'handback.json',
              seq: null,
              category: 'handback',
              snippet: truncateText(hText, 240),
              trace_md_path: traceMdPath,
            });
          }
        }
      }
    }

    return {
      query,
      count: hits.length,
      hits,
    };
  }

  readAuditMarkdown(jobId, { start_line = 1, end_line = 200 } = {}, activeRunCtx = null) {
    let content = '';
    let traceMdPath = '';

    if (activeRunCtx && activeRunCtx.meta.job_id === jobId) {
      traceMdPath = activeRunCtx.files.traceMdPath;
      content = this.buildTraceMarkdown(activeRunCtx, {
        meta: activeRunCtx.meta,
        handback: null,
        hostFacts: null,
        timelineEvents: activeRunCtx.timelineEvents,
      });
    } else {
      const runDir = this.resolveRunDir(jobId);
      if (!runDir) throw new Error(`Unknown job_id: ${jobId}`);
      traceMdPath = path.join(runDir, 'trace.md');
      if (!fs.existsSync(traceMdPath)) {
        throw new Error(`trace.md not yet generated for ${jobId}`);
      }
      content = fs.readFileSync(traceMdPath, 'utf8');
    }

    const lines = content.split(/\r?\n/);
    const startIdx = Math.max(0, start_line - 1);
    const endIdx = Math.min(lines.length, Math.max(startIdx + 1, end_line));
    return {
      job_id: jobId,
      trace_md_path: traceMdPath,
      total_lines: lines.length,
      start_line: startIdx + 1,
      end_line: endIdx,
      content: lines.slice(startIdx, endIdx).join('\n'),
    };
  }

  listThreadSummaries(activeJobsMap = null, { limit = 60, scope = 'all', hostConversationId = null } = {}) {
    const byJobId = new Map();
    for (const rec of this._readAllIndexRecords()) {
      if (rec?.job_id) {
        byJobId.set(rec.job_id, { ...rec });
      }
    }

    if (activeJobsMap && typeof activeJobsMap.values === 'function') {
      for (const job of activeJobsMap.values()) {
        const prev = byJobId.get(job.job_id) || {};
        byJobId.set(job.job_id, {
          ...prev,
          job_id: job.job_id,
          thread_id: job.thread_id || job.runCtx?.liveStats?.thread_id || prev.thread_id || null,
          parent_job_id: job.parent_job_id ?? prev.parent_job_id ?? null,
          host_conversation_id: job.host_conversation_id ?? prev.host_conversation_id ?? null,
          host_conversation_title: job.host_conversation_title ?? prev.host_conversation_title ?? null,
          batch_id: job.batch_id ?? prev.batch_id ?? null,
          batch_title: job.batch_title ?? prev.batch_title ?? null,
          role: job.role || prev.role || 'worker',
          worker_name: job.worker_name ?? prev.worker_name ?? null,
          worker_index: Number.isInteger(job.worker_index)
            ? job.worker_index
            : Number.isInteger(prev.worker_index)
              ? prev.worker_index
              : null,
          depends_on: Array.isArray(job.depends_on) ? job.depends_on : prev.depends_on || [],
          turn_number: job.turn_number || prev.turn_number || 1,
          action: job.action || prev.action || 'run',
          goal: truncateText(job.runCtx?.meta?.goal || prev.goal || '', 200),
          cwd: job.execCwd || prev.cwd,
          workspace_mode: job.workspace_mode || prev.workspace_mode,
          status: job.status || prev.status,
          backend: job.backend || prev.backend || 'exec',
          model: job.model || prev.model || null,
          started_at: job.started_at || prev.started_at,
          ended_at: job.ended_at ?? prev.ended_at ?? null,
          duration_ms: job.duration_ms ?? prev.duration_ms ?? null,
          command_count: job.runCtx?.liveStats?.command_count ?? prev.command_count ?? 0,
          file_change_count: job.runCtx?.liveStats?.file_change_count ?? prev.file_change_count ?? 0,
          error_count: job.runCtx?.liveStats?.error_count ?? prev.error_count ?? 0,
          out_of_scope_count: job.host_facts?.out_of_scope_edits?.length ?? prev.out_of_scope_count ?? 0,
          has_patch: job.host_facts ? Boolean(job.host_facts.diff_stat) : Boolean(prev.has_patch),
          handback_status: job.handback?.status || prev.handback_status || null,
          handback_summary: truncateText(job.handback?.summary || prev.handback_summary || '', 260),
          usage: job.execution_audit?.usage || job.runCtx?.liveStats?.usage || prev.usage || null,
          pressure_level: job.context_metrics?.pressure_level || prev.pressure_level || null,
          run_dir: job.runCtx?.files?.runDir || prev.run_dir,
          live_progress:
            job.status === 'running' && job.runCtx
              ? {
                  events_so_far: job.runCtx.seqCounter,
                  command_count: job.runCtx.liveStats.command_count,
                  file_change_count: job.runCtx.liveStats.file_change_count,
                  error_count: job.runCtx.liveStats.error_count,
                  latest_summary: job.runCtx.liveStats.latest_summary,
                  latest_snippet: job.runCtx.liveStats.latest_snippet || '',
                }
              : null,
        });
      }
    }

    const groups = new Map();
    for (const rec of byJobId.values()) {
      if (!this._matchesConversationScope(rec.host_conversation_id || null, { scope, hostConversationId })) {
        continue;
      }
      const key = rec.thread_id || rec.job_id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(rec);
    }

    const threads = [];
    for (const [key, runs] of groups.entries()) {
      runs.sort((a, b) => {
        const tA = a.started_at || '';
        const tB = b.started_at || '';
        if (tA !== tB) return tA.localeCompare(tB);
        return (a.turn_number || 1) - (b.turn_number || 1);
      });
      const first = runs[0];
      const latest = runs[runs.length - 1];
      const runningTurn = runs.find((r) => r.status === 'running') || null;
      const queuedTurn = !runningTurn ? runs.find((r) => r.status === 'queued') || null : null;
      const parentRec = first.parent_job_id ? byJobId.get(first.parent_job_id) : null;

      threads.push({
        key,
        thread_id: latest.thread_id || first.thread_id || null,
        latest_job_id: latest.job_id,
        status: runningTurn ? 'running' : queuedTurn ? 'queued' : latest.status || 'unknown',
        host_conversation_id: latest.host_conversation_id || first.host_conversation_id || null,
        host_conversation_title: latest.host_conversation_title || first.host_conversation_title || null,
        batch_id: latest.batch_id || first.batch_id || null,
        batch_title: latest.batch_title || first.batch_title || null,
        role: latest.role || first.role || 'worker',
        worker_name: latest.worker_name || first.worker_name || null,
        worker_index: Number.isInteger(latest.worker_index)
          ? latest.worker_index
          : Number.isInteger(first.worker_index)
            ? first.worker_index
            : null,
        depends_on: Array.isArray(latest.depends_on) ? latest.depends_on : first.depends_on || [],
        turn_count: runs.length,
        goal: first.goal || latest.goal || '(untitled)',
        latest_goal: latest.goal || first.goal || '(untitled)',
        cwd: latest.cwd || first.cwd || null,
        backend: latest.backend || first.backend || 'exec',
        model: latest.model || first.model || 'default',
        workspace_mode: latest.workspace_mode || first.workspace_mode || 'inherit',
        started_at: first.started_at || null,
        latest_started_at: latest.started_at || first.started_at || null,
        ended_at: runningTurn ? null : latest.ended_at || null,
        duration_ms: latest.duration_ms ?? null,
        command_count: latest.command_count ?? 0,
        file_change_count: latest.file_change_count ?? 0,
        error_count: latest.error_count ?? 0,
        out_of_scope_count: latest.out_of_scope_count ?? 0,
        has_patch: Boolean(latest.has_patch),
        handback_status: latest.handback_status || null,
        handback_summary: latest.handback_summary || '',
        usage: latest.usage || null,
        pressure_level: latest.pressure_level || null,
        parent_job_id: first.parent_job_id || null,
        forked_from_thread_id: parentRec?.thread_id || null,
        live_progress: runningTurn?.live_progress || null,
        turns: runs.map((r) => ({
          job_id: r.job_id,
          turn_number: r.turn_number || 1,
          action: r.action || 'run',
          status: r.status || 'unknown',
          started_at: r.started_at || null,
          ended_at: r.ended_at || null,
          duration_ms: r.duration_ms ?? null,
          goal: r.goal || '',
        })),
      });
    }

    threads.sort((a, b) => {
      const rank = (s) => (s === 'running' ? 2 : s === 'queued' ? 1 : 0);
      const rDiff = rank(b.status) - rank(a.status);
      if (rDiff !== 0) return rDiff;
      return (b.latest_started_at || '').localeCompare(a.latest_started_at || '');
    });

    return threads.slice(0, Math.max(1, limit));
  }

  listHostConversations(activeJobsMap = null, titleLookup = null) {
    const threads = this.listThreadSummaries(activeJobsMap, { limit: 500, scope: 'all' });
    const batches = this.listBatchSummaries(activeJobsMap, { limit: 200, scope: 'all' });
    const byConv = new Map();

    const ensureEntry = (rawId, storedTitle = '') => {
      const cid = rawId || '__legacy__';
      let entry = byConv.get(cid);
      if (!entry) {
        const lookedUp = cid === '__legacy__' ? 'Legacy / Unscoped' : (titleLookup?.(cid) || storedTitle || '');
        entry = {
          conversation_id: cid,
          title: lookedUp,
          thread_count: 0,
          batch_count: 0,
          running_count: 0,
          latest_started_at: '',
        };
        byConv.set(cid, entry);
      } else if (!entry.title && storedTitle && cid !== '__legacy__') {
        entry.title = storedTitle;
      }
      return entry;
    };

    for (const t of threads) {
      const entry = ensureEntry(t.host_conversation_id, t.host_conversation_title || '');
      entry.thread_count += 1;
      if (t.status === 'running' || t.status === 'queued') entry.running_count += 1;
      if ((t.latest_started_at || '') > entry.latest_started_at) {
        entry.latest_started_at = t.latest_started_at || '';
      }
    }
    for (const b of batches) {
      const entry = ensureEntry(b.host_conversation_id, b.host_conversation_title || '');
      entry.batch_count += 1;
    }

    return Array.from(byConv.values()).sort((a, b) => {
      if (a.conversation_id === '__legacy__' && b.conversation_id !== '__legacy__') return 1;
      if (b.conversation_id === '__legacy__' && a.conversation_id !== '__legacy__') return -1;
      if (b.running_count !== a.running_count) return b.running_count - a.running_count;
      return (b.latest_started_at || '').localeCompare(a.latest_started_at || '');
    });
  }

  _buildTurnConversation(meta, { memJob = null, maxItemChars = 16000 } = {}) {
    const runDir = meta.run_dir || this.resolveRunDir(meta.job_id);
    const promptPath = meta.artifacts?.prompt_md || (runDir ? path.join(runDir, 'prompt.md') : null);
    const rawEventsPath = meta.artifacts?.raw_events_jsonl || (runDir ? path.join(runDir, 'raw_events.jsonl') : null);
    const timelinePath = meta.artifacts?.timeline_jsonl || (runDir ? path.join(runDir, 'timeline.jsonl') : null);
    const handbackPath = meta.artifacts?.handback_json || (runDir ? path.join(runDir, 'handback.json') : null);
    const patchPath = meta.artifacts?.changes_patch || (runDir ? path.join(runDir, 'changes.patch') : null);
    const traceMdPath = meta.artifacts?.trace_md || (runDir ? path.join(runDir, 'trace.md') : null);

    let promptRaw = '';
    if (promptPath && fs.existsSync(promptPath)) {
      try {
        promptRaw = fs.readFileSync(promptPath, 'utf8');
      } catch {
        promptRaw = '';
      }
    }
    const promptClip = clipText(promptRaw, maxItemChars);

    const tlLines = timelinePath ? safeReadLines(timelinePath) : [];
    const rawLines = rawEventsPath ? safeReadLines(rawEventsPath) : [];

    const tlEvents = [];
    if (memJob?.runCtx?.timelineEvents?.length) {
      tlEvents.push(...memJob.runCtx.timelineEvents);
    } else {
      for (const line of tlLines) {
        try {
          tlEvents.push(JSON.parse(line));
        } catch {
          // skip
        }
      }
    }

    const items = [];
    const byItemId = new Map();
    const completedItemIds = new Set();

    const pushOrMerge = (entry) => {
      if (entry.item_id && byItemId.has(entry.item_id)) {
        const idx = byItemId.get(entry.item_id);
        items[idx] = { ...items[idx], ...entry };
      } else {
        if (entry.item_id) {
          byItemId.set(entry.item_id, items.length);
        }
        items.push(entry);
      }
      if (entry.item_id && entry.phase === 'completed') {
        completedItemIds.add(entry.item_id);
      }
    };

    const resolveRepoFile = (relOrAbs) => {
      if (!relOrAbs) return { path: '', abs_path: null, file_uri: null };
      const abs = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : meta.cwd ? path.resolve(meta.cwd, relOrAbs) : null;
      return {
        path: relOrAbs,
        abs_path: abs,
        file_uri: toFileUri(abs),
      };
    };

    for (const norm of tlEvents) {
      let rawObj = null;
      if (norm.raw_line && rawLines[norm.raw_line - 1] !== undefined) {
        try {
          rawObj = JSON.parse(rawLines[norm.raw_line - 1]);
        } catch {
          rawObj = null;
        }
      }

      const method = rawObj?.method || '';
      const rawType = rawObj?.type || '';
      const rawItem = rawObj?.item || rawObj?.params?.item || null;

      if (
        norm.category === 'lifecycle' &&
        ['thread_started', 'turn_started', 'turn_completed', 'token_usage'].includes(norm.phase)
      ) {
        continue;
      }

      if (norm.category === 'lifecycle' && norm.phase === 'steered') {
        pushOrMerge({
          kind: 'steer',
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          message: rawObj?.params?.message || norm.summary,
        });
        continue;
      }

      if (norm.category === 'lifecycle' && norm.phase === 'compacted') {
        pushOrMerge({
          kind: 'lifecycle',
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          summary: norm.summary,
        });
        continue;
      }

      if (norm.category === 'reasoning') {
        const summaryText = rawItem ? joinTextParts(rawItem.summary) : '';
        const contentText = rawItem ? joinTextParts(rawItem.content) : '';
        const rawText = rawItem?.text || contentText || '';
        const fullText = rawText || summaryText || norm.text_excerpt || '';
        const sumClip = clipText(summaryText, maxItemChars);
        const rawClip = clipText(rawText && rawText !== summaryText ? rawText : '', maxItemChars);
        const textClip = clipText(fullText, maxItemChars);
        pushOrMerge({
          kind: 'reasoning',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          summary_text: sumClip.text,
          raw_text: rawClip.text,
          text: textClip.text,
          truncated: sumClip.truncated || rawClip.truncated || textClip.truncated,
          full_length: Math.max(sumClip.full_length, rawClip.full_length, textClip.full_length),
        });
        continue;
      }

      if (norm.category === 'agent_message') {
        const fullText = rawItem?.text ?? norm.text_excerpt ?? '';
        const msgPhase = rawItem?.phase ?? norm.message_phase ?? null;
        let parsedHandback = null;
        if (msgPhase !== 'commentary' && fullText.trim().startsWith('{')) {
          try {
            const candidate = JSON.parse(fullText.trim());
            if (candidate && typeof candidate === 'object' && typeof candidate.status === 'string' && typeof candidate.summary === 'string') {
              parsedHandback = candidate;
            }
          } catch {
            parsedHandback = null;
          }
        }
        if (parsedHandback) {
          pushOrMerge({
            kind: 'handback_message',
            item_id: norm.item_id || null,
            phase: norm.phase,
            message_phase: msgPhase,
            seq: norm.seq,
            raw_line: norm.raw_line,
            timestamp: norm.timestamp,
            handback: parsedHandback,
          });
        } else {
          const clip = clipText(fullText, maxItemChars);
          pushOrMerge({
            kind: msgPhase === 'commentary' ? 'commentary' : 'agent_message',
            item_id: norm.item_id || null,
            phase: norm.phase,
            message_phase: msgPhase,
            seq: norm.seq,
            raw_line: norm.raw_line,
            timestamp: norm.timestamp,
            text: clip.text,
            truncated: clip.truncated,
            full_length: clip.full_length,
          });
        }
        continue;
      }

      if (norm.category === 'command') {
        const cmd = rawItem
          ? Array.isArray(rawItem.command)
            ? rawItem.command.join(' ')
            : rawItem.command || norm.command || ''
          : norm.command || '';
        const rawOut = rawItem
          ? rawItem.aggregated_output ?? rawItem.aggregatedOutput ?? rawItem.output ?? rawItem.stdout ?? norm.output_excerpt ?? ''
          : norm.output_excerpt || '';
        const outClip = clipText(String(rawOut), maxItemChars, { keepTail: true });
        pushOrMerge({
          kind: 'command',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          command: cmd,
          exit_code: norm.exit_code ?? rawItem?.exit_code ?? rawItem?.exitCode ?? null,
          status: norm.status || rawItem?.status || norm.phase,
          output: outClip.text,
          truncated: outClip.truncated,
          full_length: outClip.full_length,
        });
        continue;
      }

      if (norm.category === 'file_change') {
        const files = (norm.files || []).map((f) => ({
          kind: f.kind || 'modified',
          ...resolveRepoFile(f.path),
        }));
        pushOrMerge({
          kind: 'file_change',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          status: norm.status || norm.phase,
          files,
        });
        continue;
      }

      if (norm.category === 'web_search') {
        pushOrMerge({
          kind: 'web_search',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          query: norm.query || rawItem?.query || '',
          action_type: norm.action_type || rawItem?.action?.type || null,
          url: norm.url || rawItem?.action?.url || null,
          summary: norm.summary,
        });
        continue;
      }

      if (norm.category === 'mcp_tool') {
        const argsRaw = rawItem?.arguments ? JSON.stringify(rawItem.arguments, null, 2) : '';
        const resRaw = rawItem?.result ? JSON.stringify(rawItem.result, null, 2) : '';
        pushOrMerge({
          kind: 'mcp_tool',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          server: norm.server,
          tool: norm.tool,
          status: norm.status || norm.phase,
          arguments_excerpt: truncateText(argsRaw, 1200),
          result_excerpt: truncateText(resRaw, 1600),
        });
        continue;
      }

      if (norm.category === 'plan') {
        pushOrMerge({
          kind: 'plan',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          items: norm.items || rawItem?.items || [],
        });
        continue;
      }

      if (norm.category === 'subagent') {
        pushOrMerge({
          kind: 'subagent',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          tool: norm.tool,
          status: norm.status || norm.phase,
          target_thread_id: norm.target_thread_id || null,
          prompt_excerpt: norm.prompt_excerpt || '',
          summary: norm.summary || '',
        });
        continue;
      }

      if (norm.category === 'error') {
        const errDetail = rawObj?.error?.message || rawObj?.params?.error?.message || rawObj?.message || norm.detail || norm.summary;
        const clip = clipText(String(errDetail), maxItemChars);
        pushOrMerge({
          kind: 'error',
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          summary: norm.summary,
          detail: clip.text,
          truncated: clip.truncated,
        });
        continue;
      }

      // Fallback for other events (skip raw_stdout noise unless meaningful)
      if (method || rawType) {
        pushOrMerge({
          kind: 'other',
          item_id: norm.item_id || null,
          phase: norm.phase,
          seq: norm.seq,
          raw_line: norm.raw_line,
          timestamp: norm.timestamp,
          summary: norm.summary,
        });
      }
    }

    // Merge live streaming buffers for active jobs
    if (memJob?.status === 'running' && memJob.runCtx?.liveBuffers instanceof Map) {
      for (const buf of memJob.runCtx.liveBuffers.values()) {
        if (buf.item_id && completedItemIds.has(buf.item_id)) continue;
        const liveEntry = {
          kind: buf.kind || 'agent_message',
          item_id: buf.item_id,
          phase: buf.phase || 'streaming',
          is_live: true,
          timestamp: buf.updated_at,
          summary_text: buf.summary_text || '',
          raw_text: buf.raw_text || '',
          text: buf.text || '',
          command: buf.command || '',
          output: buf.output || '',
          files: (buf.files || []).map((f) => ({
            kind: f.kind || 'modified',
            ...resolveRepoFile(f.path),
          })),
          query: buf.query || '',
          server: buf.server || '',
          tool: buf.tool || '',
          status: 'running',
        };
        if (buf.item_id && byItemId.has(buf.item_id)) {
          const idx = byItemId.get(buf.item_id);
          items[idx] = { ...items[idx], ...liveEntry };
        } else {
          items.push(liveEntry);
        }
      }
    }

    const diskHandbackBundle = handbackPath ? safeReadJson(handbackPath) : null;
    const handback = memJob?.handback ?? diskHandbackBundle?.handback ?? null;
    const rawHostFacts = memJob?.host_facts ?? diskHandbackBundle?.host_facts ?? null;
    const hostFacts = rawHostFacts
      ? {
          ...rawHostFacts,
          changed_files: Array.isArray(rawHostFacts.changed_files)
            ? rawHostFacts.changed_files.map((f) => ({
                ...f,
                ...resolveRepoFile(f.path),
              }))
            : [],
        }
      : null;

    let hasPatch = false;
    if (patchPath && fs.existsSync(patchPath)) {
      try {
        hasPatch = fs.statSync(patchPath).size > 0;
      } catch {
        hasPatch = false;
      }
    }

    const activeStatus = memJob ? memJob.status : meta.status;
    return {
      job_id: meta.job_id,
      thread_id: memJob?.thread_id || meta.thread_id || null,
      parent_job_id: meta.parent_job_id || null,
      host_conversation_id: meta.host_conversation_id || null,
      host_conversation_title: meta.host_conversation_title || null,
      batch_id: meta.batch_id || null,
      batch_title: meta.batch_title || null,
      role: meta.role || 'worker',
      worker_name: meta.worker_name || null,
      worker_index: Number.isInteger(meta.worker_index) ? meta.worker_index : null,
      depends_on: Array.isArray(meta.depends_on) ? meta.depends_on : [],
      turn_number: meta.turn_number || 1,
      action: meta.action || 'run',
      status: activeStatus,
      backend: meta.backend || 'exec',
      model: meta.model || 'default',
      provider: meta.provider || null,
      sandbox: meta.sandbox || null,
      workspace_mode: meta.workspace_mode || 'inherit',
      cwd: meta.cwd || null,
      goal: meta.goal || '',
      started_at: meta.started_at || null,
      ended_at: memJob?.ended_at ?? meta.ended_at ?? null,
      duration_ms: memJob?.duration_ms ?? meta.duration_ms ?? null,
      exit_code: memJob?.exit_code ?? meta.exit_code ?? null,
      usage: memJob?.execution_audit?.usage ?? memJob?.runCtx?.liveStats?.usage ?? meta.usage ?? null,
      context_metrics: memJob?.context_metrics ?? meta.context_metrics ?? null,
      live_stats: memJob?.runCtx?.liveStats || null,
      prompt: {
        text: promptClip.text,
        truncated: promptClip.truncated,
        full_length: promptClip.full_length,
      },
      items,
      handback,
      host_facts: hostFacts,
      has_patch: hasPatch,
      trace_md_path: traceMdPath || null,
      trace_md_uri: toFileUri(traceMdPath),
    };
  }

  getConversationView({
    job_id = null,
    thread_id = null,
    view_mode = 'thread',
    activeJobsMap = null,
    maxItemChars = 16000,
    scope = 'all',
    hostConversationId = null,
  } = {}) {
    let resolvedThreadId = thread_id || null;
    let resolvedJobId = job_id || null;
    const targetRuns = [];

    const getMemOrDiskMeta = (jid) => {
      const mem = activeJobsMap?.get(jid);
      if (mem) return { ...mem.runCtx.meta, thread_id: mem.thread_id || mem.runCtx.meta.thread_id, status: mem.status };
      return this.getRunMeta(jid);
    };

    const scopedSummaries = this.listThreadSummaries(activeJobsMap, {
      limit: 200,
      scope,
      hostConversationId,
    });
    const isScoped = scope === 'current' || Boolean(hostConversationId);

    if (isScoped) {
      if (scopedSummaries.length === 0) {
        return {
          empty: true,
          thread_id: null,
          job_id: null,
          view_mode,
          turns: [],
        };
      }
      let matched = null;
      if (resolvedJobId) {
        matched = scopedSummaries.find((t) => t.latest_job_id === resolvedJobId || t.turns.some((u) => u.job_id === resolvedJobId));
      }
      if (!matched && resolvedThreadId) {
        matched = scopedSummaries.find((t) => t.thread_id === resolvedThreadId);
      }
      if (!matched) {
        matched = scopedSummaries[0];
        resolvedJobId = matched.latest_job_id;
        resolvedThreadId = matched.thread_id || null;
      }

      if (view_mode === 'turn' && resolvedJobId && matched.turns.some((u) => u.job_id === resolvedJobId)) {
        const m = getMemOrDiskMeta(resolvedJobId);
        if (m) targetRuns.push(m);
      } else {
        for (const t of matched.turns) {
          const m = getMemOrDiskMeta(t.job_id);
          if (m) targetRuns.push(m);
        }
        resolvedJobId = resolvedJobId || matched.latest_job_id;
        resolvedThreadId = matched.thread_id || null;
      }
    } else if (resolvedJobId) {
      const meta = getMemOrDiskMeta(resolvedJobId);
      if (!meta) {
        throw new Error(`Unknown job_id: ${resolvedJobId}`);
      }
      if (!resolvedThreadId && meta.thread_id) {
        resolvedThreadId = meta.thread_id;
      }
      if (view_mode === 'thread' && resolvedThreadId) {
        const threadRec = scopedSummaries.find((t) => t.thread_id === resolvedThreadId);
        if (threadRec && threadRec.turns.length > 0) {
          for (const t of threadRec.turns) {
            const m = getMemOrDiskMeta(t.job_id);
            if (m) targetRuns.push(m);
          }
        } else {
          targetRuns.push(meta);
        }
      } else {
        targetRuns.push(meta);
      }
    } else if (resolvedThreadId) {
      const threadRec = scopedSummaries.find((t) => t.thread_id === resolvedThreadId);
      if (threadRec && threadRec.turns.length > 0) {
        for (const t of threadRec.turns) {
          const m = getMemOrDiskMeta(t.job_id);
          if (m) targetRuns.push(m);
        }
      }
      if (targetRuns.length === 0) {
        throw new Error(`No runs found for thread_id: ${resolvedThreadId}`);
      }
      resolvedJobId = targetRuns[targetRuns.length - 1].job_id;
    } else {
      if (scopedSummaries.length === 0) {
        return {
          empty: true,
          thread_id: null,
          job_id: null,
          view_mode,
          turns: [],
        };
      }
      const top = scopedSummaries[0];
      resolvedThreadId = top.thread_id || null;
      resolvedJobId = top.latest_job_id;
      for (const t of top.turns) {
        const m = getMemOrDiskMeta(t.job_id);
        if (m) targetRuns.push(m);
      }
    }

    const turns = targetRuns.map((meta) =>
      this._buildTurnConversation(meta, {
        memJob: activeJobsMap?.get(meta.job_id) || null,
        maxItemChars,
      }),
    );

    const anyRunning = turns.some((t) => t.status === 'running');
    const latestTurn = turns[turns.length - 1] || null;
    return {
      empty: false,
      thread_id: resolvedThreadId || latestTurn?.thread_id || null,
      job_id: resolvedJobId || latestTurn?.job_id || null,
      view_mode,
      status: anyRunning ? 'running' : latestTurn?.status || 'unknown',
      turns,
    };
  }

  getDetailPayload(jobId, { kind = 'event', seq, raw_line, maxChars = 200000 } = {}, activeJobsMap = null) {
    if (!jobId) throw new Error('job_id is required');
    const mem = activeJobsMap?.get(jobId) || null;
    const runDir = mem?.runCtx?.files?.runDir || this.resolveRunDir(jobId);
    if (!runDir) throw new Error(`Unknown job_id: ${jobId}`);

    if (kind === 'prompt') {
      const p = path.join(runDir, 'prompt.md');
      const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      const clip = clipText(raw, maxChars);
      return { job_id: jobId, kind, ...clip };
    }
    if (kind === 'diff') {
      const p = path.join(runDir, 'changes.patch');
      const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      const clip = clipText(raw, maxChars);
      return { job_id: jobId, kind, ...clip };
    }
    if (kind === 'stderr') {
      const p = path.join(runDir, 'stderr.log');
      const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
      const clip = clipText(raw, maxChars, { keepTail: true });
      return { job_id: jobId, kind, ...clip };
    }
    if (kind === 'trace_md') {
      const activeCtx = mem && mem.status === 'running' ? mem.runCtx : null;
      const md = this.readAuditMarkdown(jobId, { start_line: 1, end_line: 5000 }, activeCtx);
      const clip = clipText(md.content, maxChars);
      return { job_id: jobId, kind, ...clip };
    }

    const detail = this.getEventDetail(jobId, { seq, raw_line });
    const rawItem = detail.raw_event?.item || detail.raw_event?.params?.item || null;
    let fullText = '';
    if (rawItem) {
      if (rawItem.type === 'reasoning') {
        fullText = rawItem.text || joinTextParts(rawItem.summary) || joinTextParts(rawItem.content) || '';
      } else if (rawItem.type === 'agent_message' || rawItem.type === 'agentMessage') {
        fullText = rawItem.text || '';
      } else {
        fullText = rawItem.aggregated_output ?? rawItem.aggregatedOutput ?? rawItem.output ?? rawItem.stdout ?? '';
      }
    }
    const clip = clipText(String(fullText || JSON.stringify(detail.raw_event, null, 2)), maxChars);
    return {
      job_id: jobId,
      kind: 'event',
      seq: detail.normalized?.seq ?? seq ?? null,
      raw_line: detail.normalized?.raw_line ?? raw_line ?? null,
      ...clip,
      normalized: detail.normalized,
      raw_event: detail.raw_event,
    };
  }
}
