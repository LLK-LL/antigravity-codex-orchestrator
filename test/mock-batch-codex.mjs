#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
let cwd = process.cwd();
let outPath = null;
const configFlags = [];
let model = null;

for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '-C' && argv[i + 1]) {
    cwd = argv[++i];
  } else if (a === '-o' && argv[i + 1]) {
    outPath = argv[++i];
  } else if (a === '-m' && argv[i + 1]) {
    model = argv[++i];
  } else if (a === '-c' && argv[i + 1]) {
    configFlags.push(argv[++i]);
  }
}

const stdinText = fs.readFileSync(0, 'utf8');
const threadId = `thr_${crypto.randomBytes(4).toString('hex')}`;

const delayMatch = stdinText.match(/\[DELAY:(\d+)\]/);
const delayMs = delayMatch ? Number.parseInt(delayMatch[1], 10) : Number.parseInt(process.env.MOCK_DELAY_MS || '15', 10);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(Number.isFinite(delayMs) ? delayMs : 15);

if (stdinText.includes('[POLICY_REFUSAL]')) {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\n');
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'msg_mid',
        type: 'agent_message',
        text: '已确认两个高风险路径，我会继续核对其他路径。',
      },
    }) + '\n',
  );
  process.stdout.write(
    JSON.stringify({
      type: 'error',
      message:
        'Reconnecting... 1/5 (stream disconnected before completion: ChatGPT: This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying. (cyber_policy)\nmagpie: gpt-6.3-astra refused this request (safety filter: cyber_policy) via ChatGPT)',
    }) + '\n',
  );
  await sleep(25000);
  process.exit(1);
}

if (stdinText.includes('[RAW_TRANSIENT_FAIL]')) {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\n');
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'msg_mid', type: 'agent_message', text: 'Intermediate work in progress' },
    }) + '\n',
  );
  process.stdout.write(
    JSON.stringify({
      type: 'error',
      message: 'Reconnecting... 5/5 (stream disconnected before completion: 503 Service Unavailable)',
    }) + '\n',
  );
  process.exit(1);
}

if (stdinText.includes('[ITEM_ERROR_FAIL]')) {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\n');
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'item_17',
        type: 'error',
        message: 'Falling back from WebSockets to HTTPS transport. 502 Bad Gateway',
      },
    }) + '\n',
  );
  process.exit(1);
}

const shouldFail = stdinText.includes('[FAIL]');
const filesChanged = [];

const writeRegex = /\[WRITE:([^=\]]+)=([^\]]*)\]/g;
let match;
while ((match = writeRegex.exec(stdinText)) !== null) {
  const relPath = match[1].trim();
  const content = match[2];
  const target = path.resolve(cwd, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const existed = fs.existsSync(target);
  fs.writeFileSync(target, content + '\n', 'utf8');
  filesChanged.push({
    path: relPath,
    action: existed ? 'modified' : 'created',
    note: 'mock write',
  });
}

const upstreamMatch = stdinText.match(/## Upstream Wave Results[\s\S]*?(?=\n## 3\.)/);
const upstreamSnippet = upstreamMatch ? upstreamMatch[0].replace(/\s+/g, ' ').trim().slice(0, 180) : '';

const summary = [
  `Mock executed in ${cwd}`,
  model ? `model=${model}` : null,
  `flags=[${configFlags.join(', ')}]`,
  upstreamSnippet ? `upstream=[${upstreamSnippet}]` : null,
].filter(Boolean).join(' | ');

const handback = {
  status: shouldFail ? 'failed' : 'completed',
  summary,
  completed_steps: shouldFail ? [] : ['step_1'],
  remaining_steps: shouldFail ? ['step_1'] : [],
  files_changed: filesChanged,
  verification: [{ command: 'mock-check', exit_code: shouldFail ? 1 : 0, summary: shouldFail ? 'failed' : 'ok' }],
  replan_trigger_hit: null,
  questions_for_orchestrator: [],
  pitfalls_discovered: [],
};

process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\n');

const fakeVerify = stdinText.includes('[FAKE_VERIFY]');
const staleVerify = stdinText.includes('[STALE_VERIFY]');

if (staleVerify && !fakeVerify) {
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'cmd_stale',
        type: 'command_execution',
        command: 'mock-check',
        exit_code: shouldFail ? 1 : 0,
        status: shouldFail ? 'failed' : 'completed',
      },
    }) + '\n',
  );
}

if (filesChanged.length > 0) {
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'fc_1',
        type: 'file_change',
        status: 'completed',
        changes: filesChanged.map((f) => ({ path: f.path, kind: f.action === 'created' ? 'add' : 'update' })),
      },
    }) + '\n',
  );
}

if (!fakeVerify && !staleVerify) {
  process.stdout.write(
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'cmd_1',
        type: 'command_execution',
        command: 'mock-check',
        exit_code: shouldFail ? 1 : 0,
        status: shouldFail ? 'failed' : 'completed',
      },
    }) + '\n',
  );
}

process.stdout.write(
  JSON.stringify({
    type: 'item.completed',
    item: { id: 'msg_1', type: 'agent_message', text: JSON.stringify(handback) },
  }) + '\n',
);
process.stdout.write(
  JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 180, reasoning_output_tokens: 40 },
  }) + '\n',
);

if (outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(handback), 'utf8');
}

process.exit(shouldFail ? 1 : 0);
