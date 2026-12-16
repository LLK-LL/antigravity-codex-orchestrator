import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectSourceCodexHome, syncLeanCodexHome } from './lean-home.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_HANDBACK_SCHEMA_PATH = path.join(PROJECT_ROOT, 'schemas', 'handback.schema.json');

let cachedCodexCommand = null;

function parseIntEnv(name, fallback) {
  const raw = Number.parseInt(process.env[name] ?? String(fallback), 10);
  return Number.isFinite(raw) ? raw : fallback;
}

export function getConfig() {
  const maxConcurrencyRaw = parseIntEnv('CODEX_MCP_MAX_CONCURRENCY', 8);
  const maxWriteConcurrencyRaw = parseIntEnv('CODEX_MCP_MAX_WRITE_CONCURRENCY', 4);
  const maxQueueSizeRaw = parseIntEnv('CODEX_MCP_MAX_QUEUE_SIZE', 32);
  const spawnStaggerMsRaw = parseIntEnv('CODEX_MCP_SPAWN_STAGGER_MS', 200);
  const defaultWaitRaw = parseIntEnv('CODEX_MCP_DEFAULT_WAIT_SECONDS', 240);
  const rawGateMode = String(process.env.CODEX_MCP_REVIEW_GATE ?? 'lean').trim().toLowerCase();
  const reviewGateMode = ['off', 'lean', 'strict'].includes(rawGateMode) ? rawGateMode : 'lean';
  const inlineDiffMaxLinesRaw = parseIntEnv('CODEX_MCP_INLINE_DIFF_MAX_LINES', 120);
  const inlineDiffMaxBytesRaw = parseIntEnv('CODEX_MCP_INLINE_DIFF_MAX_BYTES', 6144);
  const batchInlineDiffMaxBytesRaw = parseIntEnv('CODEX_MCP_BATCH_INLINE_DIFF_MAX_BYTES', 12288);
  const singleWorkerWorktree =
    reviewGateMode !== 'off'
      ? process.env.CODEX_MCP_SINGLE_WORKER_WORKTREE !== 'false'
      : process.env.CODEX_MCP_SINGLE_WORKER_WORKTREE === 'true';

  return {
    codexBin: process.env.CODEX_BIN || null,
    stateDir: process.env.CODEX_MCP_STATE_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'codex-orchestrator-state'),
    defaultModel: process.env.CODEX_MCP_DEFAULT_MODEL || null,
    defaultProvider: process.env.CODEX_MCP_DEFAULT_PROVIDER || null,
    fastModel: process.env.CODEX_MCP_FAST_MODEL || null,
    fastProvider: process.env.CODEX_MCP_FAST_PROVIDER || null,
    explorerEffort: (process.env.CODEX_MCP_EXPLORER_EFFORT || 'medium').trim(),
    verifierEffort: (process.env.CODEX_MCP_VERIFIER_EFFORT || 'medium').trim(),
    defaultInternalMultiAgent: (process.env.CODEX_MCP_INTERNAL_MULTI_AGENT || 'off').trim().toLowerCase() === 'on' ? 'on' : 'off',
    defaultSandbox: process.env.CODEX_MCP_DEFAULT_SANDBOX || 'workspace-write',
    defaultLeanMode: process.env.CODEX_MCP_LEAN_MODE !== 'false',
    defaultBackend: process.env.CODEX_MCP_BACKEND || 'exec',
    fastFailNonRetryable: process.env.CODEX_MCP_FAST_FAIL_NON_RETRYABLE !== 'false',
    defaultReasoningSummary: (process.env.CODEX_MCP_REASONING_SUMMARY ?? 'detailed').trim(),
    showRawReasoning:
      process.env.CODEX_MCP_SHOW_RAW_REASONING === '1' ||
      process.env.CODEX_MCP_SHOW_RAW_REASONING === 'true',
    maxConcurrency: maxConcurrencyRaw > 0 ? maxConcurrencyRaw : 8,
    maxWriteConcurrency: maxWriteConcurrencyRaw > 0 ? maxWriteConcurrencyRaw : 4,
    maxQueueSize: maxQueueSizeRaw > 0 ? maxQueueSizeRaw : 32,
    spawnStaggerMs: spawnStaggerMsRaw >= 0 ? spawnStaggerMsRaw : 200,
    defaultWaitSeconds: defaultWaitRaw >= 0 ? defaultWaitRaw : 240,
    warnInputTokens: parseIntEnv('CODEX_MCP_WARN_INPUT_TOKENS', 80000),
    highInputTokens: parseIntEnv('CODEX_MCP_HIGH_INPUT_TOKENS', 120000),
    warnTurns: parseIntEnv('CODEX_MCP_WARN_TURNS', 3),
    highTurns: parseIntEnv('CODEX_MCP_HIGH_TURNS', 5),
    reviewGateMode,
    inlineDiffMaxLines: inlineDiffMaxLinesRaw >= 0 ? inlineDiffMaxLinesRaw : 120,
    inlineDiffMaxBytes: inlineDiffMaxBytesRaw >= 0 ? inlineDiffMaxBytesRaw : 6144,
    batchInlineDiffMaxBytes: batchInlineDiffMaxBytesRaw >= 0 ? batchInlineDiffMaxBytesRaw : 12288,
    singleWorkerWorktree,
    handbackSchemaPath: DEFAULT_HANDBACK_SCHEMA_PATH,
  };
}

export function clearCodexCommandCache() {
  cachedCodexCommand = null;
}

export function inspectLauncherDetails(launcherPath) {
  const codexRoot = path.resolve(path.dirname(launcherPath), '..');
  let version = null;
  let directBinary = null;

  const resolveCandidate = (ver) =>
    path.join(
      codexRoot,
      'cli-runtime',
      ver,
      'package',
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe',
    );

  try {
    const content = fs.readFileSync(launcherPath, 'utf8');
    const verMatch = content.match(/['"]cli-runtime['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*['"]package['"]/);
    if (verMatch && verMatch[1]) {
      version = verMatch[1];
      const candidate = resolveCandidate(version);
      if (fs.existsSync(candidate)) {
        directBinary = candidate;
      }
    }
  } catch {
    // ignore launcher inspect errors
  }

  if (!directBinary) {
    const runtimeDir = path.join(codexRoot, 'cli-runtime');
    try {
      if (fs.existsSync(runtimeDir)) {
        const subdirs = fs
          .readdirSync(runtimeDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort()
          .reverse();
        for (const dirName of subdirs) {
          const candidate = resolveCandidate(dirName);
          if (fs.existsSync(candidate)) {
            version = version || dirName;
            directBinary = candidate;
            break;
          }
        }
      }
    } catch {
      // ignore runtime scan errors
    }
  }

  const cacheRoot = path.join(codexRoot, 'cli-cache');
  const tempRoot = path.join(codexRoot, 'cli-temp');
  const pythonRoot = path.join(codexRoot, 'cli-runtime', 'python312');
  const toolRoot = path.join(codexRoot, 'cli-runtime', 'tools');
  const nodeDir = path.dirname(launcherPath);

  for (const dir of [cacheRoot, tempRoot]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // ignore
    }
  }

  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'Path';
  const launcherEnvBase = {
    TEMP: tempRoot,
    TMP: tempRoot,
    TMPDIR: tempRoot,
    XDG_CACHE_HOME: cacheRoot,
    [pathKey]: [
      toolRoot,
      pythonRoot,
      path.join(pythonRoot, 'Scripts'),
      nodeDir,
      process.env[pathKey] || '',
    ].join(path.delimiter),
  };

  return {
    codexRoot,
    version,
    directBinary,
    launcherEnvBase,
  };
}

function classifyScriptOrBinary(targetPath) {
  const ext = path.extname(targetPath).toLowerCase();
  const base = path.basename(targetPath).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const usesCustomLauncher = base.includes('codex-launcher');
    const launcherInfo = usesCustomLauncher ? inspectLauncherDetails(targetPath) : null;
    return {
      command: process.execPath,
      prefixArgs: [targetPath],
      mode: 'node-script',
      usesCustomLauncher,
      resolvedPath: targetPath,
      launcherInfo,
    };
  }
  return {
    command: targetPath,
    prefixArgs: [],
    mode: 'binary',
    usesCustomLauncher: false,
    resolvedPath: targetPath,
    launcherInfo: null,
  };
}

function parseCmdShimForJs(cmdPath) {
  try {
    const content = fs.readFileSync(cmdPath, 'utf8');
    const dir = path.dirname(cmdPath);
    const match = content.match(/"%~dp0\\?([^"\r\n]+\.(?:js|mjs|cjs))"/i);
    if (match && match[1]) {
      const candidate = path.resolve(dir, match[1]);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // ignore read errors
  }
  return null;
}

/**
 * Resolve how to spawn Codex CLI safely without shell injection.
 * Handles Windows codex.cmd -> codex-launcher.cjs shims seamlessly.
 */
export function resolveCodexCommand(explicitBin = process.env.CODEX_BIN) {
  if (explicitBin) {
    return classifyScriptOrBinary(path.resolve(explicitBin));
  }
  if (cachedCodexCommand) {
    return cachedCodexCommand;
  }

  const isWin = process.platform === 'win32';
  const lookupCmd = isWin ? 'where.exe' : 'which';
  let candidates = [];

  try {
    const out = execFileSync(lookupCmd, ['codex'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    candidates = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    candidates = [];
  }

  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    const dir = path.dirname(candidate);
    const launcherSibling = path.join(dir, 'codex-launcher.cjs');
    if (fs.existsSync(launcherSibling)) {
      cachedCodexCommand = classifyScriptOrBinary(launcherSibling);
      return cachedCodexCommand;
    }
    if (ext === '.exe' || (!isWin && fs.existsSync(candidate))) {
      cachedCodexCommand = classifyScriptOrBinary(candidate);
      return cachedCodexCommand;
    }
  }

  for (const candidate of candidates) {
    const ext = path.extname(candidate).toLowerCase();
    if (ext === '.cmd' || ext === '.bat') {
      const jsTarget = parseCmdShimForJs(candidate);
      if (jsTarget) {
        cachedCodexCommand = classifyScriptOrBinary(jsTarget);
        return cachedCodexCommand;
      }
    }
  }

  if (candidates.length > 0 && !isWin) {
    cachedCodexCommand = classifyScriptOrBinary(candidates[0]);
    return cachedCodexCommand;
  }

  if (isWin) {
    cachedCodexCommand = {
      command: process.env.ComSpec || 'cmd.exe',
      prefixArgs: ['/d', '/s', '/c', 'codex'],
      mode: 'cmd-fallback',
      usesCustomLauncher: false,
      resolvedPath: 'codex',
      launcherInfo: null,
    };
    return cachedCodexCommand;
  }

  cachedCodexCommand = {
    command: 'codex',
    prefixArgs: [],
    mode: 'binary',
    usesCustomLauncher: false,
    resolvedPath: 'codex',
    launcherInfo: null,
  };
  return cachedCodexCommand;
}

/**
 * Prepare spawn command, args, environment, and lean-home telemetry for a Codex invocation.
 */
export function prepareCodexSpawn({ explicitBin = null, leanMode = true, stateDir, skipLeanSync = false } = {}) {
  const effectiveExplicit = explicitBin || process.env.CODEX_BIN || null;
  const resolved = resolveCodexCommand(effectiveExplicit);
  const skipIfFreshMs = skipLeanSync ? 10000 : 2000;

  // Explicit mock/binary override (e.g. unit/E2E tests)
  if (effectiveExplicit) {
    const env = {
      ...process.env,
      CODEX_MCP_LEAN_MODE: leanMode ? '1' : '0',
    };
    let leanInfo = { lean_mode: Boolean(leanMode), mode: 'explicit-bin' };
    if (leanMode && stateDir) {
      const sourceHome = detectSourceCodexHome(null);
      const leanHome = path.join(stateDir, 'lean-codex-home');
      if (fs.existsSync(sourceHome)) {
        const synced = syncLeanCodexHome({ sourceCodexHome: sourceHome, leanCodexHome: leanHome, skipIfFreshMs });
        env.CODEX_HOME = synced.lean_codex_home;
        leanInfo = { lean_mode: true, ...synced };
      } else {
        fs.mkdirSync(leanHome, { recursive: true });
        env.CODEX_HOME = leanHome;
        leanInfo = { lean_mode: true, lean_codex_home: leanHome, source_codex_home: sourceHome, stripped: null };
      }
    }
    return {
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      env,
      usesCustomLauncher: resolved.usesCustomLauncher,
      leanInfo,
    };
  }

  const leanCodexHome = stateDir ? path.join(stateDir, 'lean-codex-home') : null;
  const sourceCodexHome = detectSourceCodexHome(resolved.launcherInfo, { excludeDir: leanCodexHome });

  if (leanMode && leanCodexHome) {
    const synced = syncLeanCodexHome({ sourceCodexHome, leanCodexHome, skipIfFreshMs });

    if (resolved.launcherInfo?.directBinary) {
      return {
        command: resolved.launcherInfo.directBinary,
        prefixArgs: [],
        env: {
          ...process.env,
          ...resolved.launcherInfo.launcherEnvBase,
          CODEX_HOME: synced.lean_codex_home,
        },
        usesCustomLauncher: false,
        leanInfo: {
          lean_mode: true,
          ...synced,
        },
      };
    }

    return {
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      env: {
        ...process.env,
        CODEX_HOME: synced.lean_codex_home,
      },
      usesCustomLauncher: resolved.usesCustomLauncher,
      leanInfo: {
        lean_mode: true,
        ...synced,
      },
    };
  }

  if (resolved.launcherInfo?.directBinary) {
    return {
      command: resolved.launcherInfo.directBinary,
      prefixArgs: [],
      env: {
        ...process.env,
        ...resolved.launcherInfo.launcherEnvBase,
        CODEX_HOME: sourceCodexHome,
      },
      usesCustomLauncher: false,
      leanInfo: {
        lean_mode: false,
        source_codex_home: sourceCodexHome,
        lean_codex_home: null,
        stripped: null,
      },
    };
  }

  return {
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    env: { ...process.env, CODEX_HOME: sourceCodexHome },
    usesCustomLauncher: resolved.usesCustomLauncher,
    leanInfo: {
      lean_mode: false,
      source_codex_home: sourceCodexHome,
      lean_codex_home: null,
      stripped: null,
    },
  };
}
