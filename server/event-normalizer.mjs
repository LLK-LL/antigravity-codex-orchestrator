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

const TERMINAL_ERROR_RULES = [
  {
    category: 'policy_refusal',
    pattern:
      /safety[\s_-]*filter|\bcyber_policy\b|flagged for possible cybersecurity risk|refused this request|\bcontent_policy_violation\b|apply for Daybreak access|violat(?:es|ing)\s+(?:our\s+)?(?:usage|content|safety)\s+polic/i,
    hint: 'Upstream safety/policy filter refused the request (likely false positive). Rephrase prompt/context with neutral engineering wording and retry in a fresh run.',
  },
  {
    category: 'auth_error',
    pattern:
      /\binvalid_api_key\b|incorrect api key|\bauthentication_error\b|401 unauthorized|token.*expired.*re-?login/i,
    hint: 'Upstream authentication failed. Check Codex CLI login/credentials before retrying.',
  },
  {
    category: 'quota_exhausted',
    pattern: /\binsufficient_quota\b|\bbilling_hard_limit_reached\b|exceeded your current quota/i,
    hint: 'Upstream quota or billing limit exhausted. Report to user instead of retrying.',
  },
  {
    category: 'invalid_model',
    pattern: /\bmodel_not_found\b|the model [`'"]?[^`'"]+[`'"]? does not exist/i,
    hint: 'Requested model is unavailable on the configured provider.',
  },
];

export function extractErrorMessage(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  let msg = '';
  if (rawObj.type === 'error' || rawObj.type === 'turn.failed') {
    msg = rawObj.error?.message || rawObj.message || '';
  } else if (rawObj.type === 'item.completed' && rawObj.item?.type === 'error') {
    msg = rawObj.item.message || rawObj.item.error?.message || '';
  } else if (rawObj.method === 'error') {
    msg = rawObj.params?.error?.message || rawObj.params?.message || '';
  } else if (
    rawObj.method === 'turn/completed' &&
    (rawObj.params?.turn?.status === 'failed' || rawObj.params?.turn?.error)
  ) {
    msg = rawObj.params?.turn?.error?.message || '';
  }
  const trimmed = typeof msg === 'string' ? msg.trim() : '';
  return trimmed || null;
}

export function classifyTerminalError(message) {
  if (typeof message !== 'string' || !message.trim()) return null;
  for (const rule of TERMINAL_ERROR_RULES) {
    if (rule.pattern.test(message)) {
      return {
        category: rule.category,
        fastFail: true,
        hint: rule.hint,
      };
    }
  }
  return null;
}

export function classifyErrorCategory(message) {
  if (typeof message !== 'string' || !message.trim()) return null;
  const terminal = classifyTerminalError(message);
  if (terminal) return terminal.category;
  if (/\b429\b|rate[\s_-]*limit|too many requests/i.test(message)) {
    return 'rate_limit';
  }
  if (
    /stream disconnected|econnreset|etimedout|econnrefused|\b502\b|\b503\b|\b504\b|network error|socket hang up/i.test(
      message,
    )
  ) {
    return 'transient_network';
  }
  return 'runtime_error';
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

export function joinTextParts(val) {
  if (typeof val === 'string') return val;
  if (!Array.isArray(val)) return '';
  return val
    .map((p) => (typeof p === 'string' ? p : (p?.text || '')))
    .filter(Boolean)
    .join('\n');
}

function normalizeItemPayload(rawType, phase, item) {
  const itemType = item.type || 'unknown_item';
  const itemId = item.id || null;

  if (itemType === 'reasoning') {
    const summaryText = joinTextParts(item.summary);
    const contentText = joinTextParts(item.content);
    const text = item.text || summaryText || contentText || '';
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
    const actionType = item.action?.type || null;
    const url = item.action?.url || null;
    let actionDetail = query || actionType || '';
    if (actionType === 'open_page' && url) {
      actionDetail = `open_page ${url}`;
    } else if (actionType === 'find_in_page' && url) {
      actionDetail = `find_in_page ${query} @ ${url}`;
    }
    return {
      category: 'web_search',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      query,
      ...(actionType ? { action_type: actionType } : {}),
      ...(url ? { url } : {}),
      summary: `Web search: ${truncateText(actionDetail, 180)}`,
    };
  }

  if (itemType === 'agent_message' || itemType === 'agentMessage') {
    const text = item.text || '';
    return {
      category: 'agent_message',
      phase,
      ...(item.phase ? { message_phase: item.phase } : {}),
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

  if (
    itemType === 'collab_agent_tool_call' ||
    itemType === 'collabToolCall' ||
    itemType === 'spawn_agent' ||
    itemType === 'subagent_call' ||
    itemType === 'wait_agent'
  ) {
    const tool = item.tool || itemType;
    const status = item.status || phase;
    const targetThreadId = item.receiver_thread_id || item.thread_id || item.agent_id || null;
    const promptExcerpt = truncateText(item.prompt || item.message || '', 300);
    return {
      category: 'subagent',
      phase,
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      tool,
      status,
      target_thread_id: targetThreadId,
      prompt_excerpt: promptExcerpt,
      summary: `Subagent [${tool} ${status}]: ${truncateText(item.prompt || item.message || targetThreadId || '', 180)}`,
    };
  }

  if (itemType === 'error') {
    const message = item.message || item.error?.message || JSON.stringify(item);
    return {
      category: 'error',
      phase: 'failed',
      item_id: itemId,
      raw_type: `${rawType}:${itemType}`,
      summary: `Error: ${truncateText(message, 400)}`,
      detail: truncateText(message, 1200),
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

export function buildExecutionAudit(timelineEvents = [], options = {}) {
  const maxCommandChars = options.maxCommandChars ?? 240;
  const maxCommands = options.maxCommands ?? 50;
  let reasoningSteps = 0;
  let toolCallCount = 0;
  let subagentCallCount = 0;
  const commandsExecuted = [];
  const fileChanges = [];
  const errors = [];
  let usage = null;

  for (const ev of timelineEvents) {
    if (ev.category === 'reasoning' && ev.phase === 'completed') {
      reasoningSteps += 1;
    } else if (ev.category === 'command' && (ev.phase === 'completed' || ev.exit_code !== null)) {
      toolCallCount += 1;
      commandsExecuted.push({
        seq: ev.seq,
        command: truncateText(String(ev.command || '').replace(/\s+/g, ' ').trim(), maxCommandChars),
        exit_code: ev.exit_code,
        status: ev.status,
      });
    } else if ((ev.category === 'web_search' || ev.category === 'mcp_tool') && ev.phase === 'completed') {
      toolCallCount += 1;
    } else if (ev.category === 'subagent' && ev.phase === 'completed') {
      toolCallCount += 1;
      subagentCallCount += 1;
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

  const totalCommands = commandsExecuted.length;
  const failedCommandCount = commandsExecuted.filter((c) => c.exit_code !== null && c.exit_code !== 0).length;
  let keptCommands = commandsExecuted;
  if (totalCommands > maxCommands) {
    const failed = commandsExecuted.filter((c) => c.exit_code !== null && c.exit_code !== 0);
    const bySeq = new Map();
    for (const c of failed.slice(-maxCommands)) {
      bySeq.set(c.seq, c);
    }
    for (let i = totalCommands - 1; i >= 0 && bySeq.size < maxCommands; i -= 1) {
      const c = commandsExecuted[i];
      if (!bySeq.has(c.seq)) {
        bySeq.set(c.seq, c);
      }
    }
    keptCommands = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  }

  return {
    total_events: timelineEvents.length,
    reasoning_steps: reasoningSteps,
    command_count: totalCommands,
    failed_command_count: failedCommandCount,
    tool_call_count: toolCallCount,
    subagent_call_count: subagentCallCount,
    ...(totalCommands > keptCommands.length
      ? { commands_truncated_count: totalCommands - keptCommands.length }
      : {}),
    commands_executed: keptCommands,
    file_changes: fileChanges,
    errors,
    usage,
  };
}
