/**
 * Normalizes raw Codex `--json` JSONL events and `codex app-server` JSON-RPC
 * notifications into compact, searchable timeline entries while keeping full
 * payloads in raw_events.jsonl.
 */

export function truncateText(value, maxLen = 600) {
  if (typeof value !== 'string') return '';
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}... [truncated ${value.length - maxLen} chars]`;
}

function normalizeFileChanges(item) {
  const rawList = item.changes || item.files || [];
  if (!Array.isArray(rawList)) return [];
  return rawList.map((entry) => {
    if (typeof entry === 'string') {
      return { path: entry, kind: 'modified' };
    }
    return {
      path: entry.path || entry.file || entry.target || '',
      kind: entry.kind?.type || entry.kind || entry.action || entry.type || 'modified',
    };
  });
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const input_tokens = Number(u.input_tokens ?? u.inputTokens ?? 0) || 0;
  const cached_input_tokens = Number(u.cached_input_tokens ?? u.cachedInputTokens ?? 0) || 0;
  const output_tokens = Number(u.output_tokens ?? u.outputTokens ?? 0) || 0;
  const reasoning_output_tokens = Number(u.reasoning_output_tokens ?? u.reasoningOutputTokens ?? 0) || 0;
  const model_context_window = u.model_context_window ?? u.modelContextWindow ?? null;
  return {
    input_tokens,
    cached_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    ...(model_context_window !== null ? { model_context_window: Number(model_context_window) } : {}),
  };
}

function normalizeItemPayload(rawType, phase, item) {
  const itemType = item.type || 'unknown_item';
  const itemId = item.id || null;

  if (itemType === 'reasoning') {
    const summaryArr = Array.isArray(item.summary) ? item.summary.join(' ') : (item.summary || '');
    const contentArr = Array.isArray(item.content) ? item.content.join(' ') : '';
    const text = item.text || summaryArr || contentArr || '';
    return {
      category: 'reasoning',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      text_excerpt: truncateText(text, 600),
      summary: `Reasoning (${phase}): ${truncateText(text.replace(/\s+/g, ' ').trim(), 160)}`,
    };
  }

  if (itemType === 'command_execution' || itemType === 'commandExecution' || itemType === 'exec_command' || itemType === 'shell') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : (item.command || '');
    const exitCode = item.exit_code ?? item.exitCode ?? null;
    const status = item.status || (exitCode === 0 ? 'completed' : exitCode !== null ? 'failed' : phase);
    const output = item.aggregated_output ?? item.aggregatedOutput ?? item.output ?? item.stdout ?? '';
    return {
      category: 'command',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      command,
      exit_code: exitCode,
      status,
      output_excerpt: truncateText(output, 800),
      summary: `Command [${status}${exitCode !== null ? ` exit=${exitCode}` : ''}]: ${truncateText(command, 180)}`,
    };
  }

  if (itemType === 'file_change' || itemType === 'fileChange' || itemType === 'patch_apply') {
    const files = normalizeFileChanges(item);
    const pathsPreview = files.map((f) => `${f.kind}:${f.path}`).join(', ');
    return {
      category: 'file_change',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      status: item.status || phase,
      files,
      summary: `File change (${files.length}): ${truncateText(pathsPreview, 200)}`,
    };
  }

  if (itemType === 'mcp_tool_call' || itemType === 'mcpToolCall') {
    const server = item.server || 'unknown';
    const tool = item.tool || 'unknown';
    return {
      category: 'mcp_tool',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      server,
      tool,
      status: item.status || phase,
      summary: `MCP tool [${item.status || phase}]: ${server}/${tool}`,
    };
  }

  if (itemType === 'web_search' || itemType === 'webSearch') {
    const query = item.query || '';
    return {
      category: 'web_search',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      query,
      summary: `Web search: ${truncateText(query, 180)}`,
    };
  }

  if (itemType === 'agent_message' || itemType === 'agentMessage') {
    const text = item.text || '';
    return {
      category: 'agent_message',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      text_excerpt: truncateText(text, 800),
      summary: `Agent message: ${truncateText(text.replace(/\s+/g, ' ').trim(), 180)}`,
    };
  }

  if (itemType === 'todo_list' || itemType === 'plan') {
    const items = Array.isArray(item.items) ? item.items : [];
    return {
      category: 'plan',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      items,
      summary: `Plan update (${items.length} items)`,
    };
  }

  return {
    category: 'other',
    phase,
    item_id: itemId,
    raw_type: `${rawType}:${itemType}`,
    summary: `${rawType} (${itemType}): ${truncateText(JSON.stringify(item), 240)}`,
  };
}

export function normalizeCodexEvent(rawObj, seq, rawLine = seq, timestamp = new Date().toISOString()) {
  const rawType = rawObj?.type || rawObj?.method || 'unknown';
  const base = {
    seq,
    raw_line: rawLine,
    timestamp,
    raw_type: rawType,
    category: 'other',
    phase: null,
    summary: '',
  };

  if (!rawObj || typeof rawObj !== 'object') {
    return { ...base, summary: truncateText(String(rawObj), 300) };
  }

  // App-server JSON-RPC notifications: { method, params }
  if (typeof rawObj.method === 'string') {
    const method = rawObj.method;
    const params = rawObj.params || {};

    if (method === 'thread/started') {
      const tid = params.thread?.id || params.threadId || null;
      return {
        ...base,
        category: 'lifecycle',
        phase: 'thread_started',
        thread_id: tid,
        summary: `Thread started: ${tid || 'unknown'}`,
      };
    }

    if (method === 'turn/started') {
      return {
        ...base,
        category: 'lifecycle',
        phase: 'turn_started',
        summary: 'Turn started',
      };
    }

    if (method === 'thread/tokenUsage/updated') {
      const tu = params.tokenUsage || {};
      const last = tu.last || tu.total || null;
      const usage = normalizeUsage({
        ...(last || {}),
        model_context_window: tu.modelContextWindow ?? null,
      });
      const tokSummary = usage
        ? `in=${usage.input_tokens}, cached=${usage.cached_input_tokens}, out=${usage.output_tokens}`
        : 'updated';
      return {
        ...base,
        category: 'lifecycle',
        phase: 'token_usage',
        usage,
        summary: `Token usage (${tokSummary})`,
      };
    }

    if (method === 'turn/completed') {
      const status = params.turn?.status || 'completed';
      return {
        ...base,
        category: 'lifecycle',
        phase: 'turn_completed',
        status,
        summary: `Turn completed (${status})`,
      };
    }

    if (method === 'thread/compacted') {
      return {
        ...base,
        category: 'lifecycle',
        phase: 'compacted',
        summary: 'Thread context compacted',
      };
    }

    if (method === 'error') {
      const message = params.error?.message || params.message || JSON.stringify(params);
      return {
        ...base,
        category: 'error',
        phase: 'failed',
        summary: `Error: ${truncateText(message, 400)}`,
        detail: truncateText(message, 1200),
      };
    }

    if (method === 'item/started' || method === 'item/completed') {
      const phase = method.split('/')[1];
      const item = params.item || {};
      return { ...base, ...normalizeItemPayload(method, phase, item) };
    }

    if (method === 'orchestrator/steer') {
      return {
        ...base,
        category: 'lifecycle',
        phase: 'steered',
        summary: `Orchestrator steer: ${truncateText(params.message || '', 240)}`,
      };
    }

    return {
      ...base,
      summary: `${method}: ${truncateText(JSON.stringify(params), 240)}`,
    };
  }

  // `codex exec --json` events
  const type = rawObj.type;

  if (type === 'thread.started') {
    const tid = rawObj.thread_id || rawObj.threadId || null;
    return {
      ...base,
      category: 'lifecycle',
      phase: 'thread_started',
      thread_id: tid,
      summary: `Thread started: ${tid || 'unknown'}`,
    };
  }

  if (type === 'turn.started') {
    return {
      ...base,
      category: 'lifecycle',
      phase: 'turn_started',
      summary: 'Turn started',
    };
  }

  if (type === 'turn.completed') {
    const usage = normalizeUsage(rawObj.usage);
    const tokSummary = usage
      ? `in=${usage.input_tokens}, cached=${usage.cached_input_tokens}, out=${usage.output_tokens}`
      : 'done';
    return {
      ...base,
      category: 'lifecycle',
      phase: 'turn_completed',
      usage,
      summary: `Turn completed (${tokSummary})`,
    };
  }

  if (type === 'turn.failed' || type === 'error') {
    const message = rawObj.error?.message || rawObj.message || JSON.stringify(rawObj);
    return {
      ...base,
      category: 'error',
      phase: 'failed',
      summary: `Error: ${truncateText(message, 400)}`,
      detail: truncateText(message, 1200),
    };
  }

  if (type === 'raw_stdout') {
    return {
      ...base,
      category: 'other',
      phase: 'stdout',
      summary: truncateText(rawObj.text || '', 400),
    };
  }

  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const phase = type.split('.')[1];
    const item = rawObj.item || {};
    return { ...base, ...normalizeItemPayload(type, phase, item) };
  }

  return {
    ...base,
    summary: `${type || 'event'}: ${truncateText(JSON.stringify(rawObj), 240)}`,
  };
}

export function buildExecutionAudit(timelineEvents = []) {
  let reasoningSteps = 0;
  const commandsExecuted = [];
  const fileChanges = [];
  const errors = [];
  let usage = null;

  for (const ev of timelineEvents) {
    if (ev.category === 'reasoning' && ev.phase === 'completed') {
      reasoningSteps += 1;
    } else if (ev.category === 'command' && (ev.phase === 'completed' || ev.exit_code !== null)) {
      commandsExecuted.push({
        seq: ev.seq,
        command: ev.command,
        exit_code: ev.exit_code,
        status: ev.status,
      });
    } else if (ev.category === 'file_change' && ev.phase === 'completed') {
      fileChanges.push({
        seq: ev.seq,
        files: ev.files || [],
      });
    } else if (ev.category === 'error') {
      errors.push({
        seq: ev.seq,
        summary: ev.summary,
      });
    } else if (ev.category === 'lifecycle' && (ev.phase === 'turn_completed' || ev.phase === 'token_usage') && ev.usage) {
      usage = ev.usage;
    }
  }

  return {
    total_events: timelineEvents.length,
    reasoning_steps: reasoningSteps,
    commands_executed: commandsExecuted,
    file_changes: fileChanges,
    errors,
    usage,
  };
}
