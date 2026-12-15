/**
 * Evaluates Codex thread context pressure, cache-hit efficiency, and
 * Antigravity main-context savings, producing a handover_seed when rotation is advised.
 */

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
    current.model_context_window && current.model_context_window > 0
      ? current.input_tokens / current.model_context_window
      : null;

  if (current.input_tokens >= highInputTokens) {
    pressure_level = 'high';
    reasons.push(`turn input_tokens (${current.input_tokens}) >= highInputTokens (${highInputTokens})`);
  } else if (current.input_tokens >= warnInputTokens) {
    pressure_level = 'medium';
    reasons.push(`turn input_tokens (${current.input_tokens}) >= warnInputTokens (${warnInputTokens})`);
  }

  if (turnNumber >= highTurns) {
    pressure_level = 'high';
    reasons.push(`turn_number (${turnNumber}) >= highTurns (${highTurns})`);
  } else if (turnNumber >= warnTurns && pressure_level === 'low') {
    pressure_level = 'medium';
    reasons.push(`turn_number (${turnNumber}) >= warnTurns (${warnTurns})`);
  }

  if (windowRatio !== null) {
    if (windowRatio >= 0.75) {
      pressure_level = 'high';
      reasons.push(`context window usage ${(windowRatio * 100).toFixed(1)}% >= 75%`);
    } else if (windowRatio >= 0.5 && pressure_level === 'low') {
      pressure_level = 'medium';
      reasons.push(`context window usage ${(windowRatio * 100).toFixed(1)}% >= 50%`);
    }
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
          summary: handback?.summary || '',
          completed_steps: handback?.completed_steps || [],
          remaining_steps: handback?.remaining_steps || [],
          pitfalls_discovered: handback?.pitfalls_discovered || [],
          changed_files: (hostFacts?.changed_files || []).map((f) => f.path),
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
      model_context_window: current.model_context_window,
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
