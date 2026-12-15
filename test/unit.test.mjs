import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { DEFAULT_HANDBACK_SCHEMA_PATH, inspectLauncherDetails } from '../server/config.mjs';
import { normalizeCodexEvent, buildExecutionAudit } from '../server/event-normalizer.mjs';
import { buildOrchestratorPrompt, buildContinuePrompt } from '../server/prompt-builder.mjs';
import {
  inspectRepo,
  createWorktree,
  captureChanges,
  checkOutOfScope,
  applyWorktreePatch,
  cleanupWorktree,
} from '../server/worktree.mjs';
import { TraceStore } from '../server/trace-store.mjs';
import { extractMinimalToml, syncLeanCodexHome, detectSourceCodexHome } from '../server/lean-home.mjs';
import { evaluateContextPressure } from '../server/context-guard.mjs';

function assertStrictObjectSchema(node, pointer = '#') {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'object') {
    assert.equal(node.additionalProperties, false, `${pointer}: additionalProperties must be false`);
    const propKeys = Object.keys(node.properties || {});
    const reqKeys = node.required || [];
    for (const k of propKeys) {
      assert.ok(reqKeys.includes(k), `${pointer}: required must include property "${k}"`);
    }
    for (const [k, v] of Object.entries(node.properties || {})) {
      assertStrictObjectSchema(v, `${pointer}.properties.${k}`);
    }
  } else if (node.type === 'array' && node.items) {
    assertStrictObjectSchema(node.items, `${pointer}.items`);
  }
}

test('handback.schema.json satisfies OpenAI strict Structured Outputs constraints', () => {
  const schema = JSON.parse(fs.readFileSync(DEFAULT_HANDBACK_SCHEMA_PATH, 'utf8'));
  assertStrictObjectSchema(schema);
});

test('event-normalizer handles all Codex event types and unknown passthrough', () => {
  const events = [
    normalizeCodexEvent({ type: 'thread.started', thread_id: 'th_1' }, 1),
    normalizeCodexEvent({ type: 'turn.started' }, 2),
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'Thinking' } }, 3),
    normalizeCodexEvent(
      {
        type: 'item.completed',
        item: { id: 'i2', type: 'command_execution', command: 'npm test', exit_code: 0, status: 'completed', aggregated_output: 'ok' },
      },
      4,
    ),
    normalizeCodexEvent(
      { type: 'item.completed', item: { id: 'i3', type: 'file_change', changes: [{ path: 'src/a.js', kind: 'update' }] } },
      5,
    ),
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'i4', type: 'mcp_tool_call', server: 's', tool: 't', status: 'completed' } }, 6),
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'i5', type: 'web_search', query: 'codex' } }, 7),
    normalizeCodexEvent({ type: 'item.completed', item: { id: 'i6', type: 'future_custom_event', foo: 'bar' } }, 8),
    normalizeCodexEvent({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }, 9),
  ];

  assert.equal(events[0].thread_id, 'th_1');
  assert.equal(events[2].category, 'reasoning');
  assert.equal(events[3].category, 'command');
  assert.equal(events[4].category, 'file_change');
  assert.equal(events[5].category, 'mcp_tool');
  assert.equal(events[6].category, 'web_search');
  assert.equal(events[7].category, 'other');

  const audit = buildExecutionAudit(events);
  assert.equal(audit.total_events, 9);
  assert.equal(audit.reasoning_steps, 1);
  assert.equal(audit.commands_executed.length, 1);
  assert.equal(audit.file_changes.length, 1);
  assert.deepEqual(audit.usage, {
    input_tokens: 10,
    cached_input_tokens: 0,
    output_tokens: 5,
    reasoning_output_tokens: 0,
  });
});

test('prompt-builder includes plan steps, ownership, and replan_if triggers', () => {
  const prompt = buildOrchestratorPrompt({
    cwd: 'C:/repo',
    goal: 'Add auth',
    plan_steps: ['Step A', 'Step B'],
    owned_paths: ['src/auth/**'],
    readonly_paths: ['package.json'],
    verify_commands: ['node --test'],
    replan_if: ['API schema changed'],
  });
  assert.match(prompt, /Add auth/);
  assert.match(prompt, /src\/auth\/\*\*/);
  assert.match(prompt, /package\.json/);
  assert.match(prompt, /API schema changed/);

  const cont = buildContinuePrompt({ review_feedback: 'Fix edge case', plan_steps: ['Step C'] });
  assert.match(cont, /Fix edge case/);
  assert.match(cont, /Step C/);
});

test('worktree lifecycle: create, capture untracked + tracked, out-of-scope check, apply, cleanup', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-wt-test-'));
  const repoDir = path.join(tmpRoot, 'repo');
  const stateDir = path.join(tmpRoot, 'state');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  const info = await inspectRepo(repoDir);
  assert.equal(info.is_git_repo, true);

  const wt = await createWorktree({ repoRoot: info.repo_root, stateDir, jobId: 'job_wt1' });
  assert.ok(fs.existsSync(wt.worktree_path));

  fs.writeFileSync(path.join(wt.worktree_path, 'new_file.txt'), 'line1\nline2\n', 'utf8');
  fs.writeFileSync(path.join(wt.worktree_path, 'README.md'), 'modified\n', 'utf8');

  const changes = await captureChanges({ cwd: wt.worktree_path });
  assert.equal(changes.changed_files.length, 2);
  assert.match(changes.patch_text, /new_file\.txt/);
  assert.match(changes.patch_text, /README\.md/);

  const scope = checkOutOfScope(changes.changed_files, ['new_file.txt'], ['README.md']);
  assert.equal(scope.out_of_scope_edits.length, 1);
  assert.equal(scope.out_of_scope_edits[0].path, 'README.md');

  const patchPath = path.join(tmpRoot, 'changes.patch');
  fs.writeFileSync(patchPath, changes.patch_text, 'utf8');

  const applied = await applyWorktreePatch({ repoRoot: repoDir, patchPath });
  assert.equal(applied.applied, true);
  assert.equal(fs.readFileSync(path.join(repoDir, 'new_file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2\n');

  const cleaned = await cleanupWorktree({
    repoRoot: info.repo_root,
    worktreePath: wt.worktree_path,
    branchName: wt.branch_name,
  });
  assert.equal(cleaned.cleaned, true);
  assert.equal(fs.existsSync(wt.worktree_path), false);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('captureChanges skips inline diff body for oversized untracked files without crashing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-large-patch-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'init.txt'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Create a 300 KB untracked file (exceeds 256 KB default cap)
  fs.writeFileSync(path.join(repoDir, 'huge_output.txt'), 'A'.repeat(300 * 1024), 'utf8');

  const changes = await captureChanges({ cwd: repoDir });
  assert.equal(changes.changed_files.length, 1);
  assert.equal(changes.changed_files[0].path, 'huge_output.txt');
  assert.match(changes.diff_stat, /huge_output\.txt \(new file\)/);
  assert.match(changes.patch_text, /# Skipped inline diff:/);
  assert.equal(changes.patch_truncated, true);
  assert.equal(changes.skipped_untracked_inline_count, 1);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('TraceStore persists prompt, raw_events, timeline, trace.md and supports search/event replay', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-trace-test-'));
  const store = new TraceStore(stateDir);

  const runCtx = store.initRun(
    {
      job_id: 'job_t1',
      action: 'run',
      goal: 'Test trace persistence',
      cwd: stateDir,
      workspace_mode: 'inherit',
      status: 'running',
      started_at: new Date().toISOString(),
    },
    '# Prompt\nDo something unique_needle_123',
  );

  store.appendRawEvent(runCtx, JSON.stringify({ type: 'thread.started', thread_id: 'th_trace_1' }), {
    type: 'thread.started',
    thread_id: 'th_trace_1',
  });
  store.appendRawEvent(
    runCtx,
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'cmd1', type: 'command_execution', command: 'echo hello_trace', exit_code: 0, status: 'completed' },
    }),
    {
      type: 'item.completed',
      item: { id: 'cmd1', type: 'command_execution', command: 'echo hello_trace', exit_code: 0, status: 'completed' },
    },
  );

  store.finalizeRun(runCtx, {
    meta: { status: 'completed', ended_at: new Date().toISOString(), duration_ms: 50, exit_code: 0 },
    handback: {
      status: 'completed',
      summary: 'All good',
      completed_steps: ['step 1'],
      remaining_steps: [],
      files_changed: [],
      verification: [{ command: 'echo hello_trace', exit_code: 0, summary: 'ok' }],
      replan_trigger_hit: null,
      questions_for_orchestrator: [],
      pitfalls_discovered: [],
    },
    hostFacts: { is_git_repo: false, changed_files: [], diff_stat: '', out_of_scope_edits: [] },
    patchText: '',
  });

  const hist = store.listHistory();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].job_id, 'job_t1');

  const tl = store.getTimeline({ job_id: 'job_t1', categories: ['command'] });
  assert.equal(tl.events.length, 1);
  assert.equal(tl.events[0].command, 'echo hello_trace');

  const evDetail = store.getEventDetail('job_t1', { seq: 2 });
  assert.equal(evDetail.raw_event.item.command, 'echo hello_trace');

  const searchRes = store.searchTraces({ query: 'unique_needle_123', scope: 'prompt' });
  assert.equal(searchRes.count, 1);

  const md = store.readAuditMarkdown('job_t1', { start_line: 1, end_line: 200 });
  assert.match(md.content, /echo hello_trace/);

  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('extractMinimalToml and syncLeanCodexHome strip heavy MCP/plugins/skills/AGENTS.md', () => {
  const sampleToml = `
model_provider = "custom"
model = "gpt-6.3-astra"
notify = [
  "some-exe",
  "turn-ended"
]

[model_providers.custom]
name = "Custom Provider"
base_url = "https://api.example.com/v1"
wire_api = "responses"

[mcp_servers.academic-search]
command = "python"

[plugins."browser@desktop-bundled"]
enabled = true

[[skills.config]]
path = "/some/skill"
enabled = false
`;

  const extracted = extractMinimalToml(sampleToml);
  assert.match(extracted.toml, /model_provider = "custom"/);
  assert.match(extracted.toml, /\[model_providers\.custom\]/);
  assert.match(extracted.toml, /omit_skill_descriptions = true/);
  assert.doesNotMatch(extracted.toml, /mcp_servers/);
  assert.doesNotMatch(extracted.toml, /plugins\./);
  assert.doesNotMatch(extracted.toml, /skills\.config/);
  assert.doesNotMatch(extracted.toml, /notify/);
  assert.equal(extracted.stats.stripped_mcp_servers, 1);
  assert.equal(extracted.stats.stripped_plugins, 1);
  assert.equal(extracted.stats.stripped_skill_configs, 1);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-lean-test-'));
  const srcHome = path.join(tmpRoot, 'src-home');
  const leanHome = path.join(tmpRoot, 'lean-home');
  fs.mkdirSync(path.join(srcHome, 'skills', 's1'), { recursive: true });
  fs.mkdirSync(path.join(srcHome, 'plugins', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(srcHome, 'config.toml'), sampleToml, 'utf8');
  fs.writeFileSync(path.join(srcHome, 'AGENTS.md'), '# Heavy global prompt', 'utf8');

  const synced = syncLeanCodexHome({ sourceCodexHome: srcHome, leanCodexHome: leanHome });
  assert.equal(fs.existsSync(path.join(leanHome, 'AGENTS.md')), false);
  assert.equal(fs.readdirSync(path.join(leanHome, 'skills')).length, 0);
  assert.equal(fs.readdirSync(path.join(leanHome, 'plugins')).length, 0);
  assert.equal(synced.stripped.skills_dirs, 1);
  assert.equal(synced.stripped.plugin_dirs, 1);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('captureChanges skips inline diff body for oversized untracked files without crashing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-large-patch-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'init.txt'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Create a 300 KB untracked file (exceeds 256 KB default cap)
  fs.writeFileSync(path.join(repoDir, 'huge_output.txt'), 'A'.repeat(300 * 1024), 'utf8');

  const changes = await captureChanges({ cwd: repoDir });
  assert.equal(changes.changed_files.length, 1);
  assert.equal(changes.changed_files[0].path, 'huge_output.txt');
  assert.match(changes.diff_stat, /huge_output\.txt \(new file\)/);
  assert.match(changes.patch_text, /# Skipped inline diff:/);
  assert.equal(changes.patch_truncated, true);
  assert.equal(changes.skipped_untracked_inline_count, 1);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('evaluateContextPressure detects low/medium/high pressure and synthesizes handover_seed', () => {
  const low = evaluateContextPressure({
    usage: { input_tokens: 5000, cached_input_tokens: 2500, output_tokens: 200 },
    turnNumber: 1,
    rawEventsBytes: 10000,
    compactPayloadBytes: 1000,
  });
  assert.equal(low.pressure_level, 'low');
  assert.equal(low.recommendation, 'safe_to_continue');
  assert.equal(low.turn_tokens.cache_hit_ratio, 0.5);
  assert.equal(low.main_context_savings.saved_bytes, 9000);
  assert.equal(low.handover_seed, null);

  const high = evaluateContextPressure({
    usage: { input_tokens: 135000, cached_input_tokens: 90000, output_tokens: 1500 },
    turnNumber: 2,
    handback: { summary: 'Did A', completed_steps: ['A'], remaining_steps: ['B'], pitfalls_discovered: ['P1'] },
    hostFacts: { changed_files: [{ path: 'src/a.js', action: 'modified' }] },
  });
  assert.equal(high.pressure_level, 'high');
  assert.equal(high.recommendation, 'rotate_to_fresh_thread');
  assert.deepEqual(high.handover_seed.changed_files, ['src/a.js']);
});

test('event-normalizer handles app-server slash notifications and camelCase usage', () => {
  const e1 = normalizeCodexEvent({ method: 'thread/started', params: { thread: { id: 'th_app_1' } } }, 1);
  const e2 = normalizeCodexEvent(
    {
      method: 'item/completed',
      params: {
        item: { id: 'c1', type: 'commandExecution', command: 'node -v', exitCode: 0, status: 'completed', aggregatedOutput: 'v22' },
      },
    },
    2,
  );
  const e3 = normalizeCodexEvent(
    {
      method: 'thread/tokenUsage/updated',
      params: { tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 1200, cachedInputTokens: 600, outputTokens: 80 } } },
    },
    3,
  );
  assert.equal(e1.thread_id, 'th_app_1');
  assert.equal(e2.category, 'command');
  assert.equal(e2.exit_code, 0);
  assert.equal(e3.usage.input_tokens, 1200);
  assert.equal(e3.usage.model_context_window, 200000);
});

test('inspectLauncherDetails resolves 0.177.4 codex.exe past python312/tools', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-launcher-test-'));
  const nodeDir = path.join(tmpRoot, 'node');
  const binDir = path.join(tmpRoot, 'cli-runtime', '0.177.4', 'package', 'vendor', 'x86_64-pc-windows-msvc', 'bin');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const fakeExe = path.join(binDir, 'codex.exe');
  fs.writeFileSync(fakeExe, '', 'utf8');

  const launcherPath = path.join(nodeDir, 'codex-launcher.cjs');
  fs.writeFileSync(
    launcherPath,
    [
      "const pythonRoot = path.join(codexRoot, 'cli-runtime', 'python312');",
      "const toolRoot = path.join(codexRoot, 'cli-runtime', 'tools');",
      "const binary = path.join(codexRoot, 'cli-runtime', '0.177.4', 'package', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');",
    ].join('\n'),
    'utf8',
  );

  const details = inspectLauncherDetails(launcherPath);
  assert.equal(details.version, '0.177.4');
  assert.equal(details.directBinary, fakeExe);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('captureChanges skips inline diff body for oversized untracked files without crashing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-large-patch-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'init.txt'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Create a 300 KB untracked file (exceeds 256 KB default cap)
  fs.writeFileSync(path.join(repoDir, 'huge_output.txt'), 'A'.repeat(300 * 1024), 'utf8');

  const changes = await captureChanges({ cwd: repoDir });
  assert.equal(changes.changed_files.length, 1);
  assert.equal(changes.changed_files[0].path, 'huge_output.txt');
  assert.match(changes.diff_stat, /huge_output\.txt \(new file\)/);
  assert.match(changes.patch_text, /# Skipped inline diff:/);
  assert.equal(changes.patch_truncated, true);
  assert.equal(changes.skipped_untracked_inline_count, 1);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('dirty-repo baseline snapshot ignores pre-existing untracked/modified files on read-only and edited turns', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dirty-test-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(path.join(repoDir, 'nested'), { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Pre-existing dirty state: one modified tracked file + one untracked file inside nested/
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v2\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'nested', 'preexisting.txt'), 'old untracked\n', 'utf8');

  const baseline = await inspectRepo(repoDir);
  assert.ok(baseline.dirty_files.includes('tracked.txt'));
  assert.ok(baseline.dirty_files.includes('nested/preexisting.txt'));

  // 1. Read-only turn (no edits) -> zero changed_files, zero out_of_scope_edits, empty patch
  const noOp = await captureChanges({
    cwd: repoDir,
    baselineDirtyFiles: baseline.dirty_files,
    baselineDirtySnapshot: baseline.dirty_snapshot,
  });
  assert.equal(noOp.changed_files.length, 0);
  assert.equal(noOp.patch_text, '');
  const oosNoOp = checkOutOfScope(noOp.changed_files, [], ['**/*']);
  assert.equal(oosNoOp.out_of_scope_edits.length, 0);

  // 2. Turn modifies tracked.txt and creates nested/new_file.txt, leaving nested/preexisting.txt untouched
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v3-edited\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'nested', 'new_file.txt'), 'fresh\n', 'utf8');

  const edited = await captureChanges({
    cwd: repoDir,
    baselineDirtyFiles: baseline.dirty_files,
    baselineDirtySnapshot: baseline.dirty_snapshot,
  });
  const paths = edited.changed_files.map((f) => f.path).sort();
  assert.deepEqual(paths, ['nested/new_file.txt', 'tracked.txt']);
  assert.doesNotMatch(edited.patch_text, /preexisting\.txt/);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('captureChanges skips inline diff body for oversized untracked files without crashing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-large-patch-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'init.txt'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Create a 300 KB untracked file (exceeds 256 KB default cap)
  fs.writeFileSync(path.join(repoDir, 'huge_output.txt'), 'A'.repeat(300 * 1024), 'utf8');

  const changes = await captureChanges({ cwd: repoDir });
  assert.equal(changes.changed_files.length, 1);
  assert.equal(changes.changed_files[0].path, 'huge_output.txt');
  assert.match(changes.diff_stat, /huge_output\.txt \(new file\)/);
  assert.match(changes.patch_text, /# Skipped inline diff:/);
  assert.equal(changes.patch_truncated, true);
  assert.equal(changes.skipped_untracked_inline_count, 1);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('extractMinimalToml and syncLeanCodexHome follow Magpie/Desktop config, auth.json, and dynamic catalog', () => {
  const desktopToml = `
model = "codex/gpt-6.3-astra"
openai_base_url = "http://127.0.0.1:8080/backend-api/codex"
model_catalog_json = "magpie-desktop-models.json"
notify = [ "some-notify.exe", "turn-ended" ]

[model_providers.magpie]
name = "Local Gateway"
base_url = "http://127.0.0.1:8080/v1"
wire_api = "responses"
requires_openai_auth = true

[model_providers.custom]
name = "Custom Provider"
base_url = "http://127.0.0.1:8080/v1"
wire_api = "responses"
requires_openai_auth = false

[mcp_servers.academic-search]
type = "stdio"
`;

  const extracted = extractMinimalToml(desktopToml);
  assert.equal(extracted.catalogFile, 'magpie-desktop-models.json');
  assert.match(extracted.toml, /openai_base_url = "http:\/\/127\.0\.0\.1:8080\/backend-api\/codex"/);
  assert.match(extracted.toml, /model = "codex\/gpt-6\.3-astra"/);
  assert.match(extracted.toml, /\[model_providers\.magpie\]/);
  assert.match(extracted.toml, /\[model_providers\.custom\]/);
  assert.doesNotMatch(extracted.toml, /mcp_servers/);
  assert.doesNotMatch(extracted.toml, /notify/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-desktop-sync-'));
  const srcHome = path.join(tmpRoot, 'desktop-home');
  const leanHome = path.join(tmpRoot, 'lean-home');
  fs.mkdirSync(srcHome, { recursive: true });
  fs.writeFileSync(path.join(srcHome, 'config.toml'), desktopToml, 'utf8');
  fs.writeFileSync(path.join(srcHome, 'auth.json'), '{"token":"mock"}', 'utf8');
  fs.writeFileSync(path.join(srcHome, 'magpie-desktop-models.json'), '{"models":[]}', 'utf8');

  const synced1 = syncLeanCodexHome({ sourceCodexHome: srcHome, leanCodexHome: leanHome });
  assert.equal(synced1.catalog_file, 'magpie-desktop-models.json');
  assert.ok(fs.existsSync(path.join(leanHome, 'auth.json')));
  assert.ok(fs.existsSync(path.join(leanHome, 'magpie-desktop-models.json')));

  // Simulate switching away from Magpie/OAuth (auth.json removed in source) -> stale auth.json deleted
  fs.rmSync(path.join(srcHome, 'auth.json'));
  syncLeanCodexHome({ sourceCodexHome: srcHome, leanCodexHome: leanHome });
  assert.equal(fs.existsSync(path.join(leanHome, 'auth.json')), false);

  // detectSourceCodexHome prefers CODEX_HOME on equal/newer mtime
  const oldEnvCodexHome = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = srcHome;
    const detected = detectSourceCodexHome({ codexRoot: tmpRoot });
    assert.equal(path.resolve(detected), path.resolve(srcHome));
  } finally {
    if (oldEnvCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldEnvCodexHome;
  }

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('captureChanges skips inline diff body for oversized untracked files without crashing', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-large-patch-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'init.txt'), 'init\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Create a 300 KB untracked file (exceeds 256 KB default cap)
  fs.writeFileSync(path.join(repoDir, 'huge_output.txt'), 'A'.repeat(300 * 1024), 'utf8');

  const changes = await captureChanges({ cwd: repoDir });
  assert.equal(changes.changed_files.length, 1);
  assert.equal(changes.changed_files[0].path, 'huge_output.txt');
  assert.match(changes.diff_stat, /huge_output\.txt \(new file\)/);
  assert.match(changes.patch_text, /# Skipped inline diff:/);
  assert.equal(changes.patch_truncated, true);
  assert.equal(changes.skipped_untracked_inline_count, 1);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
