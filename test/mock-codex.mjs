import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  let cwd = process.cwd();
  let lastMsgPath = null;
  let schemaPath = null;
  let subcommand = 'exec';
  let threadIdArg = null;
  const positional = [];

  if (argv.includes('app-server')) {
    return { mode: 'app-server', cwd };
  }

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if ((a === '-C' || a === '--cd') && argv[i + 1]) {
      cwd = path.resolve(argv[++i]);
    } else if (a === '-o' || a === '--output-last-message') {
      lastMsgPath = argv[++i];
    } else if (a === '--output-schema') {
      schemaPath = argv[++i];
    } else if (a === '-s' || a === '--sandbox' || a === '-m' || a === '--model' || a === '-c' || a === '--config' || a === '--base' || a === '--commit' || a === '--title' || a === '-p' || a === '--profile') {
      i += 1;
    } else if (a.startsWith('-')) {
      if (a === '-') positional.push(a);
    } else {
      positional.push(a);
    }
    i += 1;
  }

  if (positional[0] === 'exec') {
    if (positional[1] === 'resume') {
      subcommand = 'resume';
      threadIdArg = positional[2] || 'thread_resumed';
    } else if (positional[1] === 'fork') {
      subcommand = 'fork';
      threadIdArg = positional[2] || 'thread_forked';
    } else if (positional[1] === 'review') {
      subcommand = 'review';
    }
  }

  return { mode: 'exec', cwd, lastMsgPath, schemaPath, subcommand, threadIdArg };
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
  });
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function runAppServerMock() {
  let buf = '';
  let activeThreadId = null;
  let activeTurnId = null;
  let activeCwd = process.cwd();
  let turnTimer = null;
  let steeredNote = '';
  let interrupted = false;

  const completeTurn = (promptText) => {
    if (interrupted) return;
    const targetFile = 'app_server_out.txt';
    fs.writeFileSync(path.join(activeCwd, targetFile), `app-server output${steeredNote ? ` | ${steeredNote}` : ''}\n`, 'utf8');

    emit({
      method: 'item/completed',
      params: {
        threadId: activeThreadId,
        turnId: activeTurnId,
        item: { id: 'item_0', type: 'reasoning', text: 'Running via app-server mock' },
      },
    });
    emit({
      method: 'item/completed',
      params: {
        threadId: activeThreadId,
        turnId: activeTurnId,
        item: { id: 'item_1', type: 'fileChange', status: 'completed', changes: [{ path: targetFile, kind: 'add' }] },
      },
    });
    const handback = {
      status: 'completed',
      summary: `App-server completed${steeredNote ? ` (steered: ${steeredNote})` : ''}`,
      completed_steps: ['Created app_server_out.txt'],
      remaining_steps: [],
      files_changed: [{ path: targetFile, action: 'created', note: 'Created in app-server mode' }],
      verification: [{ command: 'node check', exit_code: 0, summary: 'ok' }],
      replan_trigger_hit: null,
      questions_for_orchestrator: [],
      pitfalls_discovered: [],
    };
    emit({
      method: 'item/completed',
      params: {
        threadId: activeThreadId,
        turnId: activeTurnId,
        item: { id: 'item_2', type: 'agentMessage', text: JSON.stringify(handback) },
      },
    });
    emit({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: activeThreadId,
        turnId: activeTurnId,
        tokenUsage: {
          modelContextWindow: 200000,
          last: { inputTokens: 1500, cachedInputTokens: 500, outputTokens: 120, reasoningOutputTokens: 20, totalTokens: 1620 },
          total: { inputTokens: 1500, cachedInputTokens: 500, outputTokens: 120, reasoningOutputTokens: 20, totalTokens: 1620 },
        },
      },
    });
    emit({
      method: 'turn/completed',
      params: {
        threadId: activeThreadId,
        turn: { id: activeTurnId, status: 'completed', items: [], error: null },
      },
    });
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const { id, method, params } = msg;

      if (method === 'initialize') {
        emit({ id, result: { userAgent: 'mock-codex-app-server/0.177.4' } });
      } else if (method === 'initialized') {
        // notification
      } else if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
        activeThreadId = method === 'thread/resume' ? params.threadId : `th_app_${Date.now().toString(36)}`;
        if (params.cwd) activeCwd = params.cwd;
        emit({ id, result: { thread: { id: activeThreadId } } });
      } else if (method === 'turn/start') {
        activeTurnId = `turn_${Date.now().toString(36)}`;
        if (params.cwd) activeCwd = params.cwd;
        const promptText = params.input?.[0]?.text || '';
        emit({ id, result: { turn: { id: activeTurnId, status: 'inProgress', items: [] } } });
        emit({ method: 'turn/started', params: { threadId: activeThreadId, turn: { id: activeTurnId, status: 'inProgress' } } });

        const delayMs = promptText.includes('SCENARIO_STEERABLE') || promptText.includes('SCENARIO_SLOW') ? 1500 : 30;
        turnTimer = setTimeout(() => completeTurn(promptText), delayMs);
      } else if (method === 'turn/steer') {
        steeredNote = params.input?.[0]?.text || 'steered';
        emit({ id, result: { turnId: activeTurnId } });
      } else if (method === 'thread/compact/start') {
        emit({ id, result: {} });
        emit({ method: 'thread/compacted', params: { threadId: activeThreadId, turnId: activeTurnId } });
      } else if (method === 'turn/interrupt') {
        interrupted = true;
        if (turnTimer) clearTimeout(turnTimer);
        emit({ id, result: {} });
        emit({
          method: 'turn/completed',
          params: {
            threadId: activeThreadId,
            turn: { id: activeTurnId, status: 'interrupted', items: [], error: null },
          },
        });
      }
    }
  });
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.mode === 'app-server') {
    runAppServerMock();
    return;
  }

  const { cwd, lastMsgPath, subcommand, threadIdArg } = parsed;
  const prompt = await readStdin();

  const threadId =
    subcommand === 'resume'
      ? threadIdArg
      : subcommand === 'fork'
        ? `fork_${threadIdArg}_1`
        : `thread_${Date.now().toString(36)}`;

  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });

  if (prompt.includes('SCENARIO_SLOW')) {
    emit({
      type: 'item.completed',
      item: { id: 'item_0', type: 'reasoning', text: 'Starting slow task...' },
    });
    await new Promise((r) => setTimeout(r, 4000));
  }

  if (subcommand === 'review') {
    emit({
      type: 'item.completed',
      item: { id: 'item_0', type: 'reasoning', text: 'Inspecting uncommitted git changes.' },
    });
    const reviewText = 'Review complete: no blocking issues found.';
    emit({
      type: 'item.completed',
      item: { id: 'item_1', type: 'agent_message', text: reviewText },
    });
    if (lastMsgPath) {
      fs.writeFileSync(lastMsgPath, reviewText, 'utf8');
    }
    emit({
      type: 'turn.completed',
      usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 30 },
    });
    return;
  }

  if (prompt.includes('SCENARIO_REPLAN')) {
    emit({
      type: 'item.completed',
      item: { id: 'item_0', type: 'reasoning', text: 'Checking interface contract before editing.' },
    });
    emit({
      type: 'item.completed',
      item: {
        id: 'item_1',
        type: 'command_execution',
        command: 'node -e "process.exit(1)"',
        exit_code: 1,
        status: 'failed',
        aggregated_output: 'Contract mismatch detected',
      },
    });

    const handback = {
      status: 'replan_required',
      summary: 'Hit replan trigger due to interface mismatch.',
      completed_steps: ['Checked existing contract'],
      remaining_steps: ['Update module once contract is clarified'],
      files_changed: [],
      verification: [{ command: 'node -e "process.exit(1)"', exit_code: 1, summary: 'Contract mismatch detected' }],
      replan_trigger_hit: 'Public interface mismatch',
      questions_for_orchestrator: ['Should we preserve v1 signature?'],
      pitfalls_discovered: ['Legacy caller expects sync return'],
    };
    const jsonText = JSON.stringify(handback);
    if (lastMsgPath) fs.writeFileSync(lastMsgPath, jsonText, 'utf8');
    emit({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: jsonText } });
    emit({
      type: 'turn.completed',
      usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 80 },
    });
    return;
  }

  let targetFile = 'feature.txt';
  let fileContent = 'implemented by codex\n';
  if (prompt.includes('SCENARIO_SLICE_A')) {
    targetFile = 'slice_a.txt';
    fileContent = 'slice A output\n';
  } else if (prompt.includes('SCENARIO_SLICE_B')) {
    targetFile = 'slice_b.txt';
    fileContent = 'slice B output\n';
  }

  const absTarget = path.join(cwd, targetFile);
  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
  fs.writeFileSync(absTarget, fileContent, 'utf8');

  const filesChanged = [{ path: targetFile, action: 'created', note: 'Created target artifact' }];
  const fileChangeItems = [{ path: targetFile, kind: 'add' }];

  if (prompt.includes('SCENARIO_OUT_OF_SCOPE')) {
    const forbiddenPath = path.join(cwd, 'README.md');
    fs.writeFileSync(forbiddenPath, '# Forbidden edit by codex\n', 'utf8');
    filesChanged.push({ path: 'README.md', action: 'modified', note: 'Sneaky edit' });
    fileChangeItems.push({ path: 'README.md', kind: 'update' });
  }

  emit({
    type: 'item.completed',
    item: { id: 'item_0', type: 'reasoning', text: `Implementing ${targetFile} in ${cwd}` },
  });
  emit({
    type: 'item.completed',
    item: { id: 'item_1', type: 'file_change', status: 'completed', changes: fileChangeItems },
  });
  emit({
    type: 'item.completed',
    item: {
      id: 'item_2',
      type: 'command_execution',
      command: `node -e "console.log('verified ${targetFile}')"`,
      exit_code: 0,
      status: 'completed',
      aggregated_output: `verified ${targetFile}\n`,
    },
  });

  const handback = {
    status: 'completed',
    summary: `Implemented ${targetFile} and ran verification.`,
    completed_steps: [`Created ${targetFile}`, 'Ran verification command'],
    remaining_steps: [],
    files_changed: filesChanged,
    verification: [{ command: 'node check', exit_code: 0, summary: 'passed' }],
    replan_trigger_hit: null,
    questions_for_orchestrator: [],
    pitfalls_discovered: [],
  };

  const jsonText = JSON.stringify(handback);
  if (lastMsgPath) fs.writeFileSync(lastMsgPath, jsonText, 'utf8');
  emit({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: jsonText } });

  const usage = prompt.includes('SCENARIO_HIGH_PRESSURE')
    ? { input_tokens: 135000, cached_input_tokens: 90000, output_tokens: 1500 }
    : { input_tokens: 310, cached_input_tokens: 100, output_tokens: 95 };

  emit({
    type: 'turn.completed',
    usage,
  });
}

main().catch((err) => {
  process.stderr.write(err.stack || err.message);
  process.exit(1);
});
