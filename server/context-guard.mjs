import fs from 'node:fs';
import path from 'node:path';
import { truncateText } from './event-normalizer.mjs';

/**
 * Evaluates Codex thread context pressure, cache-hit efficiency, and
 * Antigravity main-context savings, producing a handover_seed when rotation is advised.
 */

function findSessionRolloutFile(dir, threadId, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  entries.sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(threadId)) {
      return path.join(dir, entry.name);
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const hit = findSessionRolloutFile(path.join(dir, entry.name), threadId, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Reads the latest single-request `last_token_usage` and `model_context_window`
 * from Codex CLI's persisted rollout JSONL under `$CODEX_HOME/sessions`.
 */
export function readSessionLastTokenUsage(codexHome, threadId) {
  if (!codexHome || !threadId) return null;
  try {
    const sessionsDir = path.join(codexHome, 'sessions');
    if (!fs.existsSync(sessionsDir)) return null;
    const rolloutPath = findSessionRolloutFile(sessionsDir, threadId, 0);
    if (!rolloutPath) return null;

    const stat = fs.statSync(rolloutPath);
    if (!stat.size) return null;
    const maxBytes = 131072;
    const readSize = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(rolloutPath, 'r');
    try {
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    } finally {
      fs.closeSync(fd);
    }

    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes('token_count')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.payload?.type !== 'token_count') continue;
      const info = obj.payload.info;
      const last = info?.last_token_usage;
      if (last && typeof last === 'object') {
        return {
          input_tokens: Number(last.input_tokens ?? 0) || 0,
          cached_input_tokens: Number(last.cached_input_tokens ?? 0) || 0,
          output_tokens: Number(last.output_tokens ?? 0) || 0,
          reasoning_output_tokens: Number(last.reasoning_output_tokens ?? 0) || 0,
          model_context_window: info.model_context_window != null ? Number(info.model_context_window) : null,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function extractUsageFields(usage) {
  if (!usage || typeof usage !== 'object') {
    return {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      model_context_window: null,
    };
  }
  const input_tokens = Number(usage.input_tokens ?? usage.inputTokens ?? 0) || 0;
  const cached_input_tokens = Number(usage.cached_input_tokens ?? usage.cachedInputTokens ?? 0) || 0;
  const output_tokens = Number(usage.output_tokens ?? usage.outputTokens ?? 0) || 0;
  const reasoning_output_tokens = Number(usage.reasoning_output_tokens ?? usage.reasoningOutputTokens ?? 0) || 0;
  const model_context_window =
    usage.model_context_window ?? usage.modelContextWindow ?? null;

  return {
    input_tokens,
    cached_input_tokens,
    output_tokens,
    reasoning_output_tokens,
    model_context_window: model_context_window !== null ? Number(model_context_window) : null,
  };
}

export function evaluateContextPressure({
  usage,
  lastUsage = null,
  backend = 'exec',
  toolCallCount = 0,
  turnNumber = 1,
  priorRuns = [],
  handback = null,
  hostFacts = null,
  rawEventsBytes = 0,
  compactPayloadBytes = 0,
  config = {},
} = {}) {
  const warnInputTokens = config.warnInputTokens ?? 80000;
  const highInputTokens = config.highInputTokens ?? 120000;
  const warnTurns = config.warnTurns ?? 3;
  const highTurns = config.highTurns ?? 5;

  const current = extractUsageFields(usage);
  const uncached_input_tokens = Math.max(0, current.input_tokens - current.cached_input_tokens);
  const cache_hit_ratio =
    current.input_tokens > 0
      ? Number((current.cached_input_tokens / current.input_tokens).toFixed(4))
      : 0;

  let contextTokens = current.input_tokens;
  let effectiveWindow = current.model_context_window;
  let contextSource = 'turn_usage';

  if (lastUsage && Number(lastUsage.input_tokens ?? lastUsage.inputTokens ?? 0) > 0) {
    const last = extractUsageFields(lastUsage);
    contextTokens = last.input_tokens;
    effectiveWindow = last.model_context_window ?? current.model_context_window;
    contextSource = 'last_request';
  } else if (backend === 'exec' && toolCallCount >= 2 && current.input_tokens > 0) {
    contextTokens = Math.min(
      current.input_tokens,
      Math.round((2 * current.input_tokens) / (toolCallCount + 2)),
    );
    effectiveWindow = current.model_context_window;
    contextSource = 'estimated_exec_peak';
  }

  let cumulative_input_tokens = current.input_tokens;
  let cumulative_cached_input_tokens = current.cached_input_tokens;
  let cumulative_output_tokens = current.output_tokens;

  for (const prev of priorRuns) {
    const u = extractUsageFields(prev?.usage);
    cumulative_input_tokens += u.input_tokens;
    cumulative_cached_input_tokens += u.cached_input_tokens;
    cumulative_output_tokens += u.output_tokens;
  }

  const cumulative_uncached_input_tokens = Math.max(
    0,
    cumulative_input_tokens - cumulative_cached_input_tokens,
  );

  const saved_bytes = Math.max(0, rawEventsBytes - compactPayloadBytes);
  const compression_ratio =
    rawEventsBytes > 0
      ? Number((1 - compactPayloadBytes / rawEventsBytes).toFixed(4))
      : 0;

  const reasons = [];
  let pressure_level = 'low';

  const windowRatio =
    effectiveWindow && effectiveWindow > 0 ? contextTokens / effectiveWindow : null;

  if (windowRatio !== null) {
    if (windowRatio >= 0.75) {
      pressure_level = 'high';
      reasons.push(
        `context window usage ${(windowRatio * 100).toFixed(1)}% (${contextTokens}/${effectiveWindow}) >= 75%`,
      );
    } else if (windowRatio >= 0.5) {
      pressure_level = 'medium';
      reasons.push(
        `context window usage ${(windowRatio * 100).toFixed(1)}% (${contextTokens}/${effectiveWindow}) >= 50%`,
      );
    }
  } else if (contextTokens >= highInputTokens) {
    pressure_level = 'high';
    reasons.push(
      `estimated context (${contextTokens}, ${contextSource}) >= highInputTokens (${highInputTokens})`,
    );
  } else if (contextTokens >= warnInputTokens) {
    pressure_level = 'medium';
    reasons.push(
      `estimated context (${contextTokens}, ${contextSource}) >= warnInputTokens (${warnInputTokens})`,
    );
  }

  if (turnNumber >= highTurns) {
    pressure_level = 'high';
    reasons.push(`turn_number (${turnNumber}) >= highTurns (${highTurns})`);
  } else if (turnNumber >= warnTurns && pressure_level === 'low') {
    pressure_level = 'medium';
    reasons.push(`turn_number (${turnNumber}) >= warnTurns (${warnTurns})`);
  }

  const recommendation =
    pressure_level === 'high'
      ? 'rotate_to_fresh_thread'
      : pressure_level === 'medium'
        ? 'monitor_or_compact'
        : 'safe_to_continue';

  const handover_seed =
    pressure_level === 'low'
      ? null
      : {
          summary: truncateText(String(handback?.summary || ''), 500),
          completed_steps: (handback?.completed_steps || [])
            .slice(0, 10)
            .map((s) => truncateText(String(s), 160)),
          remaining_steps: (handback?.remaining_steps || [])
            .slice(0, 10)
            .map((s) => truncateText(String(s), 160)),
          pitfalls_discovered: (handback?.pitfalls_discovered || [])
            .slice(0, 10)
            .map((s) => truncateText(String(s), 200)),
          changed_files: (hostFacts?.changed_files || []).slice(0, 50).map((f) => f.path),
        };

  return {
    pressure_level,
    recommendation,
    reasons,
    turn_tokens: {
      input_tokens: current.input_tokens,
      cached_input_tokens: current.cached_input_tokens,
      uncached_input_tokens,
      output_tokens: current.output_tokens,
      reasoning_output_tokens: current.reasoning_output_tokens,
      cache_hit_ratio,
      estimated_context_tokens: contextTokens,
      context_source: contextSource,
      context_window_ratio: windowRatio !== null ? Number(windowRatio.toFixed(4)) : null,
      model_context_window: effectiveWindow,
    },
    cumulative_tokens: {
      total_turns: turnNumber,
      input_tokens: cumulative_input_tokens,
      cached_input_tokens: cumulative_cached_input_tokens,
      uncached_input_tokens: cumulative_uncached_input_tokens,
      output_tokens: cumulative_output_tokens,
    },
    main_context_savings: {
      raw_events_bytes: rawEventsBytes,
      compact_return_bytes: compactPayloadBytes,
      saved_bytes,
      compression_ratio,
    },
    handover_seed,
  };
}
