import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const _lastSyncCache = new Map();

export function clearLeanSyncCache() {
  _lastSyncCache.clear();
}

const TOP_LEVEL_WHITELIST = new Set([
  'model_provider',
  'model',
  'openai_base_url',
  'chatgpt_base_url',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'show_raw_agent_reasoning',
  'hide_agent_reasoning',
  'cli_auth_credentials_store',
  'model_catalog_json',
  'model_context_window',
  'model_auto_compact_token_limit',
  'oss_provider',
]);

function getConfigMtimeMs(dirPath) {
  if (!dirPath) return null;
  const cfgPath = path.join(dirPath, 'config.toml');
  try {
    if (!fs.existsSync(cfgPath)) return null;
    return fs.statSync(cfgPath).mtimeMs;
  } catch {
    return null;
  }
}

function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
}

/**
 * Detect Codex Desktop / CC-Switch / Magpie's active CODEX_HOME.
 * Compares process.env.CODEX_HOME and ~/.codex and picks whichever has the newer config.toml
 * (preferring CODEX_HOME on tie), falling back to launcher cli-home only if neither exists.
 */
export function detectSourceCodexHome(launcherInfo = null, options = {}) {
  if (process.env.CODEX_MCP_SOURCE_HOME) {
    return path.resolve(process.env.CODEX_MCP_SOURCE_HOME);
  }

  const excludeDir = options.excludeDir || null;
  const rawEnvHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : null;
  const envHome = rawEnvHome && !sameResolvedPath(rawEnvHome, excludeDir) ? rawEnvHome : null;
  const userHome = path.join(os.homedir(), '.codex');

  const envMtime = getConfigMtimeMs(envHome);
  const userMtime = sameResolvedPath(envHome, userHome) ? null : getConfigMtimeMs(userHome);

  if (envMtime !== null && userMtime !== null) {
    return userMtime > envMtime ? userHome : envHome;
  }
  if (envMtime !== null) {
    return envHome;
  }
  if (userMtime !== null) {
    return userHome;
  }

  if (envHome && fs.existsSync(envHome)) {
    return envHome;
  }
  if (fs.existsSync(userHome)) {
    return userHome;
  }
  if (launcherInfo?.codexRoot) {
    return path.join(launcherInfo.codexRoot, 'cli-home');
  }
  return userHome;
}

function parseTopLevelKey(line) {
  const m = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=/);
  return m ? m[1] : null;
}

function parseTomlStringValue(line) {
  const m = line.match(/^\s*[A-Za-z0-9_.-]+\s*=\s*(['"])(.*)\1\s*(?:#.*)?$/);
  return m ? m[2] : null;
}

function normalizeWindowsSandboxMode(rawMode) {
  const mode = String(rawMode ?? '').trim().toLowerCase();
  if (mode === 'elevated' || mode === 'preserve' || mode === 'off' || mode === 'unelevated') {
    return mode;
  }
  return 'unelevated';
}

/**
 * Strip heavy MCP servers, plugins, marketplaces, skills.config, hooks, desktop,
 * tui, and notify hooks from config.toml while preserving model, model_provider,
 * openai_base_url, model_catalog_json, [model_providers.*], and [windows] sections.
 */
export function extractMinimalToml(rawToml = '', options = {}) {
  const platform = options.platform ?? process.platform;
  const requestedWindowsSandbox = normalizeWindowsSandboxMode(
    options.windowsSandbox ?? process.env.CODEX_MCP_WINDOWS_SANDBOX,
  );
  const lines = String(rawToml).split(/\r?\n/);
  const outputLines = [];
  const windowsSectionLines = [];
  let currentSection = null; // null = top-level
  let keepCurrentSection = true;
  let inMultilineTopKey = false;
  let bracketDepth = 0;
  let catalogFile = null;
  let sourceWindowsSandbox = null;

  let strippedMcpServers = 0;
  let strippedPlugins = 0;
  let strippedSkillConfigs = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    const arrayTableMatch = trimmed.match(/^\[\[([^\]]+)\]\]/);
    const tableMatch = !arrayTableMatch ? trimmed.match(/^\[([^\]]+)\]/) : null;

    if (!inMultilineTopKey && (arrayTableMatch || tableMatch)) {
      const sectionName = (arrayTableMatch ? arrayTableMatch[1] : tableMatch[1]).trim();
      currentSection = sectionName;

      if (sectionName === 'model_providers' || sectionName.startsWith('model_providers.')) {
        keepCurrentSection = true;
        outputLines.push(line);
      } else if (sectionName === 'windows') {
        keepCurrentSection = true;
      } else {
        keepCurrentSection = false;
        if (sectionName.startsWith('mcp_servers.')) {
          strippedMcpServers += 1;
        } else if (sectionName.startsWith('plugins.')) {
          strippedPlugins += 1;
        } else if (sectionName === 'skills.config') {
          strippedSkillConfigs += 1;
        }
      }
      continue;
    }

    if (currentSection === null) {
      if (inMultilineTopKey) {
        if (keepCurrentSection) {
          outputLines.push(line);
        }
        for (const ch of line) {
          if (ch === '[') bracketDepth += 1;
          else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        }
        if (bracketDepth === 0) {
          inMultilineTopKey = false;
        }
        continue;
      }

      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }

      const key = parseTopLevelKey(line);
      if (key) {
        const keep = TOP_LEVEL_WHITELIST.has(key);
        keepCurrentSection = keep;
        if (keep) {
          outputLines.push(line);
          if (key === 'model_catalog_json') {
            catalogFile = parseTomlStringValue(line);
          }
        }
        let depth = 0;
        for (const ch of line) {
          if (ch === '[') depth += 1;
          else if (ch === ']') depth = Math.max(0, depth - 1);
        }
        if (depth > 0) {
          inMultilineTopKey = true;
          bracketDepth = depth;
        }
      }
      continue;
    }

    if (currentSection === 'windows') {
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const key = parseTopLevelKey(line);
      if (key === 'sandbox') {
        sourceWindowsSandbox = parseTomlStringValue(line);
      } else if (key === 'shell_path') {
        // Codex CLI >= 0.177.x warns on deprecated/unrecognized windows.shell_path
      } else {
        windowsSectionLines.push(line);
      }
      continue;
    }

    if (keepCurrentSection) {
      outputLines.push(line);
    }
  }

  let effectiveWindowsSandbox = null;
  if (platform === 'win32') {
    if (requestedWindowsSandbox !== 'off') {
      effectiveWindowsSandbox =
        requestedWindowsSandbox === 'preserve'
          ? (sourceWindowsSandbox || 'unelevated')
          : requestedWindowsSandbox;
      outputLines.push('', '[windows]', `sandbox = "${effectiveWindowsSandbox}"`, ...windowsSectionLines);
    } else if (windowsSectionLines.length > 0) {
      outputLines.push('', '[windows]', ...windowsSectionLines);
    }
  } else if (windowsSectionLines.length > 0 || sourceWindowsSandbox) {
    outputLines.push('', '[windows]');
    if (sourceWindowsSandbox) {
      outputLines.push(`sandbox = "${sourceWindowsSandbox}"`);
    }
    outputLines.push(...windowsSectionLines);
  }

  outputLines.push('', '[features]', 'omit_skill_descriptions = true', '');

  return {
    toml: outputLines.join('\n').replace(/\n{3,}/g, '\n\n').trimStart(),
    catalogFile,
    windows_sandbox: effectiveWindowsSandbox,
    stats: {
      stripped_mcp_servers: strippedMcpServers,
      stripped_plugins: strippedPlugins,
      stripped_skill_configs: strippedSkillConfigs,
      windows_sandbox: effectiveWindowsSandbox,
    },
  };
}

function countEntries(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return 0;
    return fs.readdirSync(dirPath).length;
  } catch {
    return 0;
  }
}

function writeFileIfChanged(targetPath, content) {
  if (fs.existsSync(targetPath)) {
    try {
      const existing = fs.readFileSync(targetPath, 'utf8');
      if (existing === content) return;
    } catch {
      // overwrite
    }
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    if (err && (err.code === 'EPERM' || err.code === 'EXDEV' || err.code === 'EBUSY')) {
      fs.writeFileSync(targetPath, content, 'utf8');
    } else {
      throw err;
    }
  }
}

function getFileMtimeMs(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Sync minimal provider/model/auth/catalog configuration from sourceCodexHome into leanCodexHome
 * without ever modifying sourceCodexHome or copying skills, plugins, or AGENTS.md.
 */
export function syncLeanCodexHome({
  sourceCodexHome,
  leanCodexHome,
  platform = process.platform,
  windowsSandbox = process.env.CODEX_MCP_WINDOWS_SANDBOX,
  skipIfFreshMs = 0,
} = {}) {
  const srcConfigPath = path.join(sourceCodexHome, 'config.toml');
  const srcAuthPath = path.join(sourceCodexHome, 'auth.json');
  const leanConfigPath = path.join(leanCodexHome, 'config.toml');
  const cacheKey = `${path.resolve(sourceCodexHome)}=>${path.resolve(leanCodexHome)}:${platform}:${String(windowsSandbox ?? '')}`;
  const configMtimeMs = getFileMtimeMs(srcConfigPath);
  const authMtimeMs = getFileMtimeMs(srcAuthPath);

  if (skipIfFreshMs > 0) {
    const cached = _lastSyncCache.get(cacheKey);
    if (
      cached &&
      Date.now() - cached.syncedAtMs <= skipIfFreshMs &&
      cached.configMtimeMs === configMtimeMs &&
      cached.authMtimeMs === authMtimeMs &&
      (configMtimeMs === null || fs.existsSync(leanConfigPath))
    ) {
      return cached.result;
    }
  }

  fs.mkdirSync(leanCodexHome, { recursive: true });
  fs.mkdirSync(path.join(leanCodexHome, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(leanCodexHome, 'plugins'), { recursive: true });

  // Ensure AGENTS.md never exists in leanCodexHome
  const leanAgents = path.join(leanCodexHome, 'AGENTS.md');
  if (fs.existsSync(leanAgents)) {
    fs.rmSync(leanAgents, { force: true });
  }

  let stats = {
    stripped_mcp_servers: 0,
    stripped_plugins: 0,
    stripped_skill_configs: 0,
  };
  let catalogFile = null;
  let windowsSandboxMode = null;

  if (fs.existsSync(srcConfigPath)) {
    const rawToml = fs.readFileSync(srcConfigPath, 'utf8');
    const extracted = extractMinimalToml(rawToml, { platform, windowsSandbox });
    stats = extracted.stats;
    catalogFile = extracted.catalogFile;
    windowsSandboxMode = extracted.windows_sandbox;
    writeFileIfChanged(leanConfigPath, extracted.toml);
  }

  if (windowsSandboxMode === 'elevated') {
    const srcSandboxDir = path.join(sourceCodexHome, '.sandbox');
    const leanSandboxDir = path.join(leanCodexHome, '.sandbox');
    for (const markerName of ['setup_marker.json', 'deny_read_acl_state.json']) {
      const srcMarker = path.join(srcSandboxDir, markerName);
      if (fs.existsSync(srcMarker)) {
        try {
          writeFileIfChanged(path.join(leanSandboxDir, markerName), fs.readFileSync(srcMarker, 'utf8'));
        } catch {
          // ignore unreadable marker
        }
      }
    }
  }

  const leanAuthPath = path.join(leanCodexHome, 'auth.json');
  if (fs.existsSync(srcAuthPath)) {
    const authContent = fs.readFileSync(srcAuthPath, 'utf8');
    writeFileIfChanged(leanAuthPath, authContent);
  } else if (fs.existsSync(leanAuthPath)) {
    // Remove stale auth.json when user switches away from OAuth/Magpie
    fs.rmSync(leanAuthPath, { force: true });
  }

  // Sync the referenced model catalog (plus fallback known catalog filenames)
  const catalogCandidates = new Set();
  if (catalogFile && !path.isAbsolute(catalogFile)) {
    catalogCandidates.add(catalogFile);
  }
  catalogCandidates.add('magpie-desktop-models.json');
  catalogCandidates.add('cc-switch-model-catalog.json');

  for (const relName of catalogCandidates) {
    const srcCatalogPath = path.join(sourceCodexHome, relName);
    if (fs.existsSync(srcCatalogPath)) {
      try {
        const catContent = fs.readFileSync(srcCatalogPath, 'utf8');
        writeFileIfChanged(path.join(leanCodexHome, relName), catContent);
      } catch {
        // ignore unreadable catalog symlink
      }
    }
  }

  const result = {
    lean_codex_home: leanCodexHome,
    source_codex_home: sourceCodexHome,
    catalog_file: catalogFile,
    windows_sandbox: windowsSandboxMode,
    stripped: {
      skills_dirs: countEntries(path.join(sourceCodexHome, 'skills')),
      plugin_dirs: countEntries(path.join(sourceCodexHome, 'plugins')),
      mcp_servers: stats.stripped_mcp_servers,
      plugins_config: stats.stripped_plugins,
      skill_configs: stats.stripped_skill_configs,
    },
  };

  _lastSyncCache.set(cacheKey, {
    syncedAtMs: Date.now(),
    configMtimeMs,
    authMtimeMs,
    result,
  });

  return result;
}
