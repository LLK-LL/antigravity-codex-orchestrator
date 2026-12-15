import fs from 'node:fs';
import path from 'node:path';
import { normalizeCodexEvent, truncateText } from './event-normalizer.mjs';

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

function renderMarkdownTableRow(cells) {
  return `| ${cells.map((c) => String(c ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')).join(' | ')} |`;
}

export class TraceStore {
  constructor(stateDir) {
    this.stateDir = stateDir;
    this.runsDir = path.join(stateDir, 'runs');
    this.indexPath = path.join(stateDir, 'index.jsonl');
    fs.mkdirSync(this.runsDir, { recursive: true });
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
      turn_number: fullMeta.turn_number || 1,
      action: fullMeta.action || 'run',
      goal: truncateText(fullMeta.goal || '', 200),
      cwd: fullMeta.cwd,
      workspace_mode: fullMeta.workspace_mode,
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
      liveStats: {
        command_count: 0,
        file_change_count: 0,
        error_count: 0,
        latest_summary: 'Starting...',
        thread_id: fullMeta.thread_id || null,
        usage: null,
      },
    };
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

    if (normalized.thread_id) {
      runCtx.liveStats.thread_id = normalized.thread_id;
      runCtx.meta.thread_id = normalized.thread_id;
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

    return normalized;
  }

  appendStderr(runCtx, chunk) {
    if (!chunk) return;
    fs.appendFileSync(runCtx.files.stderrPath, chunk, 'utf8');
  }

  buildTraceMarkdown(runCtx, { meta, handback, hostFacts, timelineEvents }) {
    const lines = [
      `# Codex Execution Trace: ${meta.job_id}`,
      '',
      '## 1. Metadata',
      '| Field | Value |',
      '| --- | --- |',
      renderMarkdownTableRow(['Job ID', meta.job_id]),
      renderMarkdownTableRow(['Thread ID', meta.thread_id || '(none)']),
      renderMarkdownTableRow(['Action / Turn', `${meta.action || 'run'} (turn ${meta.turn_number || 1})`]),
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
      lines.push('');
    }

    return lines.join('\n');
  }

  finalizeRun(runCtx, { meta, handback, hostFacts, patchText = '' }) {
    const finalMeta = {
      ...runCtx.meta,
      ...meta,
    };
    fs.writeFileSync(runCtx.files.metaPath, JSON.stringify(finalMeta, null, 2), 'utf8');
    fs.writeFileSync(
      runCtx.files.handbackPath,
      JSON.stringify({ handback: handback || null, host_facts: hostFacts || null }, null, 2),
      'utf8',
    );
    fs.writeFileSync(runCtx.files.patchPath, patchText || '', 'utf8');

    const md = this.buildTraceMarkdown(runCtx, {
      meta: finalMeta,
      handback,
      hostFacts,
      timelineEvents: runCtx.timelineEvents,
    });
    fs.writeFileSync(runCtx.files.traceMdPath, md, 'utf8');

    this._appendIndexRecord({
      job_id: finalMeta.job_id,
      thread_id: finalMeta.thread_id || null,
      parent_job_id: finalMeta.parent_job_id || null,
      turn_number: finalMeta.turn_number || 1,
      action: finalMeta.action || 'run',
      goal: truncateText(finalMeta.goal || '', 200),
      cwd: finalMeta.cwd,
      workspace_mode: finalMeta.workspace_mode,
      status: finalMeta.status,
      handback_status: handback?.status || null,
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
      out_of_scope_count: hostFacts?.out_of_scope_edits?.length || 0,
      run_dir: runCtx.files.runDir,
      trace_md_path: runCtx.files.traceMdPath,
    });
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
}
