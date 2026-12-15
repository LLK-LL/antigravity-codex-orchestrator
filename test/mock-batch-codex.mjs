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
