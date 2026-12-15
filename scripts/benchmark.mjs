import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { JobManager } from '../server/job-manager.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const BENCH_PROVIDER = process.env.BENCH_PROVIDER || undefined;
const BENCH_MODEL = process.env.BENCH_MODEL || undefined;
const BENCH_EFFORT = process.env.BENCH_EFFORT || 'medium';

function createBenchRepo(label) {
  const benchBase = path.join(PROJECT_ROOT, '.bench-tmp');
  fs.mkdirSync(benchBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(benchBase, `${label}-`));
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: `bench-${label}`, version: '1.0.0', type: 'module' }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Cron Benchmark Repo\n', 'utf8');
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'bench@example.com'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });
  return { root, repoDir };
}

async function runHiddenSuite1(repoDir) {
  const modPath = path.join(repoDir, 'src', 'mini-cron.mjs');
  if (!fs.existsSync(modPath)) {
    return { passed: 0, total: 14, failures: ['src/mini-cron.mjs not found'] };
  }
  const mod = await import(`${pathToFileURL(modPath).href}?t=${Date.now()}`);
  const tests = [
    ['exports parseCron and nextOccurrences', () => {
      assert.equal(typeof mod.parseCron, 'function');
      assert.equal(typeof mod.nextOccurrences, 'function');
    }],
    ['every 15 minutes from 2026-01-01T00:07:00Z', () => {
      const res = mod.nextOccurrences('*/15 * * * *', new Date('2026-01-01T00:07:00Z'), 3);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T00:15:00.000Z',
        '2026-01-01T00:30:00.000Z',
        '2026-01-01T00:45:00.000Z',
      ]);
    }],
    ['exact minute match advances strictly after fromDate', () => {
      const res = mod.nextOccurrences('0 * * * *', new Date('2026-01-01T01:00:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T02:00:00.000Z',
        '2026-01-01T03:00:00.000Z',
      ]);
    }],
    ['range with step 1-5/2 in minute', () => {
      const res = mod.nextOccurrences('1-5/2 0 * * *', new Date('2026-01-01T00:00:00Z'), 3);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T00:01:00.000Z',
        '2026-01-01T00:03:00.000Z',
        '2026-01-01T00:05:00.000Z',
      ]);
    }],
    ['list a,b,c in hours', () => {
      const res = mod.nextOccurrences('0 2,14,22 * * *', new Date('2026-01-01T00:00:00Z'), 3);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T02:00:00.000Z',
        '2026-01-01T14:00:00.000Z',
        '2026-01-01T22:00:00.000Z',
      ]);
    }],
    ['case-insensitive month names JAN-DEC', () => {
      const res = mod.nextOccurrences('0 0 15 jan,DeC *', new Date('2026-01-01T00:00:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-15T00:00:00.000Z',
        '2026-12-15T00:00:00.000Z',
      ]);
    }],
    ['case-insensitive weekday names MON-FRI', () => {
      // 2026-01-02 is Friday
      const res = mod.nextOccurrences('0 9 * * fri', new Date('2026-01-01T00:00:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-02T09:00:00.000Z',
        '2026-01-09T09:00:00.000Z',
      ]);
    }],
    ['both 0 and 7 represent Sunday', () => {
      // 2026-01-04 is Sunday
      const r0 = mod.nextOccurrences('0 8 * * 0', new Date('2026-01-01T00:00:00Z'), 1);
      const r7 = mod.nextOccurrences('0 8 * * 7', new Date('2026-01-01T00:00:00Z'), 1);
      assert.equal(r0[0].toISOString(), '2026-01-04T08:00:00.000Z');
      assert.equal(r7[0].toISOString(), '2026-01-04T08:00:00.000Z');
    }],
    ['POSIX OR semantics when both dom and dow are restricted', () => {
      // 1st of month OR Monday: 2026-01-01 is Thu (dom=1), 2026-01-05 is Mon (dow=1)
      const res = mod.nextOccurrences('0 0 1 * MON', new Date('2025-12-31T00:00:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T00:00:00.000Z',
        '2026-01-05T00:00:00.000Z',
      ]);
    }],
    ['leap year Feb 29 (2028 is next leap year)', () => {
      const res = mod.nextOccurrences('0 0 29 2 *', new Date('2026-01-01T00:00:00Z'), 1);
      assert.equal(res[0].toISOString(), '2028-02-29T00:00:00.000Z');
    }],
    ['month-end 31st skips 30-day months', () => {
      const res = mod.nextOccurrences('0 0 31 * *', new Date('2026-03-31T01:00:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-05-31T00:00:00.000Z',
        '2026-07-31T00:00:00.000Z',
      ]);
    }],
    ['rejects wrong field count', () => {
      assert.throws(() => mod.parseCron('* * * *'));
      assert.throws(() => mod.parseCron('* * * * * *'));
    }],
    ['rejects out-of-range values', () => {
      assert.throws(() => mod.parseCron('60 * * * *'));
      assert.throws(() => mod.parseCron('* 24 * * *'));
      assert.throws(() => mod.parseCron('* * 32 * *'));
      assert.throws(() => mod.parseCron('* * * 13 *'));
      assert.throws(() => mod.parseCron('* * * * 8'));
    }],
    ['rejects invalid step / inverted range', () => {
      assert.throws(() => mod.parseCron('*/0 * * * *'));
      assert.throws(() => mod.parseCron('10-5 * * * *'));
    }],
  ];

  let passed = 0;
  const failures = [];
  for (const [name, fn] of tests) {
    try {
      fn();
      passed += 1;
    } catch (err) {
      failures.push(`${name}: ${err.message}`);
    }
  }
  return { passed, total: tests.length, failures };
}

async function runHiddenSuite2(repoDir) {
  const modPath = path.join(repoDir, 'src', 'mini-cron.mjs');
  if (!fs.existsSync(modPath)) {
    return { passed: 0, total: 10, failures: ['src/mini-cron.mjs not found'] };
  }
  const mod = await import(`${pathToFileURL(modPath).href}?t2=${Date.now()}`);
  const tests = [
    ['exports matches and prevOccurrence', () => {
      assert.equal(typeof mod.matches, 'function');
      assert.equal(typeof mod.prevOccurrence, 'function');
    }],
    ['@hourly macro', () => {
      const res = mod.nextOccurrences('@hourly', new Date('2026-01-01T00:10:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T01:00:00.000Z',
        '2026-01-01T02:00:00.000Z',
      ]);
    }],
    ['@daily macro', () => {
      const res = mod.nextOccurrences('@daily', new Date('2026-01-01T00:10:00Z'), 1);
      assert.equal(res[0].toISOString(), '2026-01-02T00:00:00.000Z');
    }],
    ['@weekly macro', () => {
      const res = mod.nextOccurrences('@weekly', new Date('2026-01-01T00:00:00Z'), 1);
      assert.equal(res[0].toISOString(), '2026-01-04T00:00:00.000Z');
    }],
    ['@monthly macro', () => {
      const res = mod.nextOccurrences('@monthly', new Date('2026-01-01T00:01:00Z'), 1);
      assert.equal(res[0].toISOString(), '2026-02-01T00:00:00.000Z');
    }],
    ['@yearly and @annually macros', () => {
      const r1 = mod.nextOccurrences('@yearly', new Date('2026-06-01T00:00:00Z'), 1);
      const r2 = mod.nextOccurrences('@annually', new Date('2026-06-01T00:00:00Z'), 1);
      assert.equal(r1[0].toISOString(), '2027-01-01T00:00:00.000Z');
      assert.equal(r2[0].toISOString(), '2027-01-01T00:00:00.000Z');
    }],
    ['matches(expr, date) positive & negative', () => {
      assert.equal(mod.matches('15 10 * * *', new Date('2026-01-01T10:15:00Z')), true);
      assert.equal(mod.matches('15 10 * * *', new Date('2026-01-01T10:16:00Z')), false);
    }],
    ['prevOccurrence strictly before fromDate', () => {
      const prev = mod.prevOccurrence('0 * * * *', new Date('2026-01-01T03:00:00Z'));
      assert.equal(prev.toISOString(), '2026-01-01T02:00:00.000Z');
    }],
    ['prevOccurrence across year/leap boundary', () => {
      const prev = mod.prevOccurrence('0 0 29 2 *', new Date('2026-01-01T00:00:00Z'));
      assert.equal(prev.toISOString(), '2024-02-29T00:00:00.000Z');
    }],
    ['Turn 1 regression: parseCron & POSIX OR still work', () => {
      const res = mod.nextOccurrences('0 0 1 * MON', new Date('2025-12-31T00:00:00Z'), 2);
      assert.deepEqual(res.map((d) => d.toISOString()), [
        '2026-01-01T00:00:00.000Z',
        '2026-01-05T00:00:00.000Z',
      ]);
    }],
  ];

  let passed = 0;
  const failures = [];
  for (const [name, fn] of tests) {
    try {
      fn();
      passed += 1;
    } catch (err) {
      failures.push(`${name}: ${err.message}`);
    }
  }
  return { passed, total: tests.length, failures };
}

function summarizeRun(report, suite) {
  const cm = report.context_metrics || {};
  const tt = cm.turn_tokens || {};
  const mcs = cm.main_context_savings || {};
  return {
    job_id: report.job_id,
    thread_id: report.thread_id,
    status: report.status,
    handback_status: report.handback?.status || null,
    duration_ms: report.duration_ms,
    input_tokens: tt.input_tokens ?? 0,
    cached_input_tokens: tt.cached_input_tokens ?? 0,
    uncached_input_tokens: tt.uncached_input_tokens ?? 0,
    output_tokens: tt.output_tokens ?? 0,
    cache_hit_ratio: tt.cache_hit_ratio ?? 0,
    raw_events_bytes: mcs.raw_events_bytes ?? 0,
    compact_return_bytes: mcs.compact_return_bytes ?? 0,
    main_context_compression_ratio: mcs.compression_ratio ?? 0,
    out_of_scope_edits: report.host_facts?.out_of_scope_edits?.length ?? 0,
    hidden_tests: suite,
    trace_md: report.artifacts?.trace_md || null,
  };
}

async function runArm({ label, leanMode, stateDir }) {
  const { root, repoDir } = createBenchRepo(label);
  const jm = new JobManager({
    stateDir,
    defaultWaitSeconds: 300,
    defaultLeanMode: leanMode,
  });

  try {
    console.log(`\n=== Running ${label} (lean_mode=${leanMode}) Turn 1 ===`);
    const turn1 = await jm.dispatchRun({
      cwd: repoDir,
      goal: 'Implement a zero-dependency Node.js ESM UTC cron parser and scheduler in src/mini-cron.mjs.',
      context: 'Target runtime is Node.js 22 ESM. Keep package.json untouched.',
      plan_steps: [
        'Create src/mini-cron.mjs exporting parseCron(expr) and nextOccurrences(expr, fromDate, count).',
        'Support 5-field UTC cron (minute hour dom month dow): *, */n, a-b, a-b/n, a,b,c.',
        'Support case-insensitive month names (JAN-DEC) and weekday names (SUN-SAT), with both 0 and 7 as Sunday.',
        'Implement POSIX OR semantics when both day-of-month and day-of-week are restricted (not *).',
        'Handle leap years and month-end rollovers accurately; throw Error on invalid field count, out-of-range values, */0, or inverted ranges.',
        'Verify with a quick node -e smoke test (do not leave extra test files behind).',
      ],
      owned_paths: ['src/mini-cron.mjs'],
      readonly_paths: ['package.json', 'README.md'],
      verify_commands: ['node -e "import(\'./src/mini-cron.mjs\').then(m => console.log(m.nextOccurrences(\'*/15 * * * *\', new Date(\'2026-01-01T00:07:00Z\'), 2).map(d => d.toISOString())))"'],
      replan_if: ['Requires external npm packages'],
      workspace_mode: 'inherit',
      sandbox: 'workspace-write',
      ...(BENCH_PROVIDER ? { provider: BENCH_PROVIDER } : {}),
      ...(BENCH_MODEL ? { model: BENCH_MODEL } : {}),
      reasoning_effort: BENCH_EFFORT,
      lean_mode: leanMode,
      backend: 'exec',
      wait_seconds: 300,
    });

    const suite1 = await runHiddenSuite1(repoDir);
    console.log(`${label} Turn 1 done: status=${turn1.status}, tokens_in=${turn1.context_metrics?.turn_tokens?.input_tokens}, suite1=${suite1.passed}/${suite1.total}`);

    console.log(`=== Running ${label} (lean_mode=${leanMode}) Turn 2 (codex_continue) ===`);
    const turn2 = await jm.dispatchContinue({
      thread_id: turn1.thread_id,
      review_feedback:
        'Great progress. Now extend src/mini-cron.mjs to support @hourly, @daily, @weekly, @monthly, @yearly, and @annually macros, plus export matches(expr, date) and prevOccurrence(expr, fromDate) while preserving all Turn 1 behavior.',
      plan_steps: [
        'Add macro expansion for @hourly, @daily, @weekly, @monthly, @yearly, @annually.',
        'Export matches(expr, date) returning boolean (UTC minute precision).',
        'Export prevOccurrence(expr, fromDate) returning the latest matching UTC Date strictly before fromDate.',
        'Run a node -e smoke check covering macros, matches, and prevOccurrence.',
      ],
      owned_paths: ['src/mini-cron.mjs'],
      readonly_paths: ['package.json', 'README.md'],
      verify_commands: ['node -e "import(\'./src/mini-cron.mjs\').then(m => console.log(m.matches(\'@daily\', new Date(\'2026-01-02T00:00:00Z\')), m.prevOccurrence(\'0 * * * *\', new Date(\'2026-01-01T03:00:00Z\')).toISOString()))"'],
      ...(BENCH_PROVIDER ? { provider: BENCH_PROVIDER } : {}),
      ...(BENCH_MODEL ? { model: BENCH_MODEL } : {}),
      reasoning_effort: BENCH_EFFORT,
      lean_mode: leanMode,
      backend: 'exec',
      wait_seconds: 300,
    });

    const suite2 = await runHiddenSuite2(repoDir);
    console.log(`${label} Turn 2 done: status=${turn2.status}, tokens_in=${turn2.context_metrics?.turn_tokens?.input_tokens}, suite2=${suite2.passed}/${suite2.total}`);

    return {
      label,
      lean_mode: leanMode,
      lean_info: turn1.lean_info,
      turn1: summarizeRun(turn1, suite1),
      turn2: summarizeRun(turn2, suite2),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    const benchBase = path.join(PROJECT_ROOT, '.bench-tmp');
    try {
      if (fs.existsSync(benchBase) && fs.readdirSync(benchBase).length === 0) {
        fs.rmdirSync(benchBase);
      }
    } catch {
      // ignore
    }
  }
}

async function runAppServerSmoke(stateDir) {
  const { root, repoDir } = createBenchRepo('appserver');
  const jm = new JobManager({
    stateDir,
    defaultWaitSeconds: 180,
    defaultLeanMode: true,
  });

  try {
    console.log('\n=== Running Arm C: AppServerBackend Live Smoke Check ===');
    const res = await jm.dispatchRun({
      cwd: repoDir,
      goal: 'Create src/ping.mjs exporting ping() returning "pong", then verify it with node -e.',
      plan_steps: ['Create src/ping.mjs', 'Verify with node -e'],
      owned_paths: ['src/ping.mjs'],
      readonly_paths: ['package.json', 'README.md'],
      verify_commands: ['node -e "import(\'./src/ping.mjs\').then(m => console.log(m.ping()))"'],
      ...(BENCH_PROVIDER ? { provider: BENCH_PROVIDER } : {}),
      ...(BENCH_MODEL ? { model: BENCH_MODEL } : {}),
      reasoning_effort: 'low',
      lean_mode: true,
      backend: 'app-server',
      wait_seconds: 180,
    });

    const pingExists = fs.existsSync(path.join(repoDir, 'src', 'ping.mjs'));
    console.log(`Arm C done: status=${res.status}, pingExists=${pingExists}, tokens_in=${res.context_metrics?.turn_tokens?.input_tokens}`);
    return {
      ...summarizeRun(res, { passed: pingExists ? 1 : 0, total: 1, failures: pingExists ? [] : ['src/ping.mjs missing'] }),
      backend: 'app-server',
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    const benchBase = path.join(PROJECT_ROOT, '.bench-tmp');
    try {
      if (fs.existsSync(benchBase) && fs.readdirSync(benchBase).length === 0) {
        fs.rmdirSync(benchBase);
      }
    } catch {
      // ignore
    }
  }
}

function pctReduction(baseline, lean) {
  if (!baseline || baseline <= 0) return 0;
  return Number((((baseline - lean) / baseline) * 100).toFixed(2));
}

async function main() {
  const benchStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bench-state-'));
  try {
    const armA = await runArm({ label: 'armA-heavy', leanMode: false, stateDir: benchStateDir });
    const armB = await runArm({ label: 'armB-lean', leanMode: true, stateDir: benchStateDir });
    const armC = await runAppServerSmoke(benchStateDir);

    const aTotalIn = armA.turn1.input_tokens + armA.turn2.input_tokens;
    const bTotalIn = armB.turn1.input_tokens + armB.turn2.input_tokens;
    const aTotalOut = armA.turn1.output_tokens + armA.turn2.output_tokens;
    const bTotalOut = armB.turn1.output_tokens + armB.turn2.output_tokens;

    const comparison = {
      turn1_input_token_reduction_pct: pctReduction(armA.turn1.input_tokens, armB.turn1.input_tokens),
      turn2_input_token_reduction_pct: pctReduction(armA.turn2.input_tokens, armB.turn2.input_tokens),
      total_input_token_reduction_pct: pctReduction(aTotalIn, bTotalIn),
      total_input_tokens_saved: aTotalIn - bTotalIn,
      total_output_token_delta: bTotalOut - aTotalOut,
      turn1_duration_reduction_pct: pctReduction(armA.turn1.duration_ms, armB.turn1.duration_ms),
      turn2_duration_reduction_pct: pctReduction(armA.turn2.duration_ms, armB.turn2.duration_ms),
      armA_hidden_score: `${armA.turn1.hidden_tests.passed + armA.turn2.hidden_tests.passed}/${armA.turn1.hidden_tests.total + armA.turn2.hidden_tests.total}`,
      armB_hidden_score: `${armB.turn1.hidden_tests.passed + armB.turn2.hidden_tests.passed}/${armB.turn1.hidden_tests.total + armB.turn2.hidden_tests.total}`,
    };

    const report = {
      timestamp: new Date().toISOString(),
      provider: BENCH_PROVIDER || '(active codex config)',
      model: BENCH_MODEL || '(active codex config)',
      state_dir: benchStateDir,
      armA_heavy: armA,
      armB_lean: armB,
      armC_app_server_smoke: armC,
      comparison,
    };

    const outPath = path.join(PROJECT_ROOT, 'benchmark-report.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    console.log('\n=== BENCHMARK SUMMARY ===');
    console.log(JSON.stringify(comparison, null, 2));
    console.log(`Report saved to: ${outPath}`);
  } catch (err) {
    console.error('Benchmark failed:', err.stack || err.message);
    process.exitCode = 1;
  }
}

main();
