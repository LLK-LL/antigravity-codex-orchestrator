import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

async function runGit(args, cwd) {
  return execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: GIT_MAX_BUFFER,
  });
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function statDirtyEntry(repoRoot, item) {
  const abs = path.join(repoRoot, item.path);
  try {
    const st = fs.statSync(abs);
    return { code: item.code, size: st.size, mtimeMs: st.mtimeMs, missing: false };
  } catch {
    return { code: item.code, size: 0, mtimeMs: 0, missing: true };
  }
}

export async function inspectRepo(cwd) {
  try {
    const { stdout: topOut } = await runGit(['rev-parse', '--show-toplevel'], cwd);
    const repoRoot = path.resolve(topOut.trim());
    let headCommit = null;
    try {
      const { stdout: headOut } = await runGit(['rev-parse', 'HEAD'], repoRoot);
      headCommit = headOut.trim();
    } catch {
      headCommit = null;
    }

    let branch = null;
    try {
      const { stdout: branchOut } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
      branch = branchOut.trim();
    } catch {
      branch = null;
    }

    const { stdout: statusOut } = await runGit(['status', '--porcelain=v1', '-uall'], repoRoot);
    const parsed = statusOut
      .split(/\r?\n/)
      .filter(Boolean)
      .map(parsePorcelainLine);
    const dirtyFiles = parsed.map((item) => item.path);
    const dirtySnapshot = {};
    for (const item of parsed) {
      dirtySnapshot[item.path] = statDirtyEntry(repoRoot, item);
    }

    return {
      is_git_repo: true,
      repo_root: repoRoot,
      head_commit: headCommit,
      branch,
      dirty_files: dirtyFiles,
      dirty_snapshot: dirtySnapshot,
    };
  } catch {
    return {
      is_git_repo: false,
      repo_root: null,
      head_commit: null,
      branch: null,
      dirty_files: [],
      dirty_snapshot: null,
    };
  }
}

export async function createWorktree({ repoRoot, stateDir, jobId, baseRef = 'HEAD' }) {
  const worktreesRoot = path.join(stateDir, 'worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, jobId);
  const branchName = `codex-orch/${jobId}`;

  await runGit(['worktree', 'add', '-b', branchName, worktreePath, baseRef], repoRoot);

  let baseCommit = null;
  try {
    const { stdout } = await runGit(['rev-parse', 'HEAD'], worktreePath);
    baseCommit = stdout.trim();
  } catch {
    baseCommit = null;
  }

  return {
    worktree_path: worktreePath,
    branch_name: branchName,
    base_commit: baseCommit,
  };
}

function buildUntrackedUnifiedDiff(relPath, absPath) {
  let content;
  try {
    const buf = fs.readFileSync(absPath);
    // Skip binary files
    if (buf.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath} added\n`;
    }
    content = buf.toString('utf8');
  } catch {
    return '';
  }

  const lines = content.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const hunkCount = lines.length;
  const body = lines.map((l) => `+${l}`).join('\n');
  return [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${hunkCount} @@`,
    body,
    '',
  ].join('\n');
}

function parsePorcelainLine(line) {
  const code = line.slice(0, 2);
  let filePath = line.slice(3).trim();
  if (filePath.includes(' -> ')) {
    filePath = filePath.split(' -> ').pop().trim();
  }
  // Strip surrounding quotes if git quoted non-ASCII/spaces
  if (filePath.startsWith('"') && filePath.endsWith('"')) {
    filePath = filePath.slice(1, -1);
  }
  let action = 'modified';
  if (code === '??' || code.includes('A')) action = 'created';
  else if (code.includes('D')) action = 'deleted';
  else if (code.includes('R')) action = 'renamed';
  return { code, path: toPosix(filePath), action };
}

export async function captureChanges({ cwd, baselineDirtyFiles = [], baselineDirtySnapshot = null }) {
  const repoInfo = await inspectRepo(cwd);
  if (!repoInfo.is_git_repo) {
    return {
      is_git_repo: false,
      changed_files: [],
      diff_stat: '',
      patch_text: '',
      head_commit: null,
    };
  }

  const { stdout: statusOut } = await runGit(['status', '--porcelain=v1', '-uall'], cwd);
  const parsed = statusOut
    .split(/\r?\n/)
    .filter(Boolean)
    .map(parsePorcelainLine);

  const baselineSet = new Set(baselineDirtyFiles.map(toPosix));
  const changedItems = parsed.filter((item) => {
    if (baselineDirtySnapshot) {
      const prev = baselineDirtySnapshot[item.path];
      if (!prev) return true;
      const cur = statDirtyEntry(repoInfo.repo_root, item);
      return cur.code !== prev.code || cur.missing !== prev.missing || cur.size !== prev.size || cur.mtimeMs !== prev.mtimeMs;
    }
    return !baselineSet.has(item.path);
  });
  const changedFiles = changedItems.map(({ path: p, action }) => ({ path: p, action }));

  if (changedFiles.length === 0) {
    return {
      is_git_repo: true,
      changed_files: [],
      diff_stat: '',
      patch_text: '',
      head_commit: repoInfo.head_commit,
    };
  }

  let diffStat = '';
  try {
    const { stdout } = await runGit(['diff', '--stat'], cwd);
    diffStat = stdout.trim();
  } catch {
    diffStat = '';
  }

  let patchText = '';
  try {
    const { stdout } = await runGit(['diff'], cwd);
    patchText = stdout;
  } catch {
    patchText = '';
  }

  // Append untracked files (only those newly created/modified in this turn) to patch_text & diff_stat
  const changedPathSet = new Set(changedFiles.map((f) => f.path));
  const untracked = parsed.filter((item) => item.code === '??' && changedPathSet.has(item.path));
  if (untracked.length > 0) {
    const untrackedDiffs = [];
    const untrackedStats = [];
    for (const item of untracked) {
      const abs = path.join(cwd, item.path);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        untrackedDiffs.push(buildUntrackedUnifiedDiff(item.path, abs));
        untrackedStats.push(` ${item.path} (new file)`);
      }
    }
    if (untrackedDiffs.length > 0) {
      patchText = [patchText.trimEnd(), ...untrackedDiffs].filter(Boolean).join('\n') + '\n';
    }
    if (untrackedStats.length > 0) {
      diffStat = [diffStat, ...untrackedStats].filter(Boolean).join('\n');
    }
  }

  return {
    is_git_repo: true,
    changed_files: changedFiles,
    diff_stat: diffStat,
    patch_text: patchText,
    head_commit: repoInfo.head_commit,
  };
}

function globToRegex(pattern) {
  const norm = toPosix(pattern).replace(/\/+$/, '');
  let regexStr = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
          continue;
        }
        regexStr += '.*';
        i += 2;
        continue;
      }
      regexStr += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
      continue;
    }
    regexStr += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  // If pattern has no glob wildcard, allow matching either exact file or directory prefix
  if (!norm.includes('*') && !norm.includes('?')) {
    regexStr += '(?:/.*)?$';
  } else {
    regexStr += '$';
  }
  const flags = process.platform === 'win32' ? 'i' : '';
  return new RegExp(regexStr, flags);
}

function matchesAnyPattern(filePath, patterns) {
  const norm = toPosix(filePath);
  return patterns.some((pat) => globToRegex(pat).test(norm));
}

export function checkOutOfScope(changedFiles = [], ownedPaths = [], readonlyPaths = []) {
  const outOfScopeEdits = [];
  const hasOwned = Array.isArray(ownedPaths) && ownedPaths.length > 0;
  const hasReadonly = Array.isArray(readonlyPaths) && readonlyPaths.length > 0;

  for (const entry of changedFiles) {
    const filePath = typeof entry === 'string' ? entry : entry.path;
    if (!filePath) continue;
    if (hasReadonly && matchesAnyPattern(filePath, readonlyPaths)) {
      outOfScopeEdits.push({
        path: filePath,
        reason: 'Modified a path listed in readonly_paths',
      });
      continue;
    }
    if (hasOwned && !matchesAnyPattern(filePath, ownedPaths)) {
      outOfScopeEdits.push({
        path: filePath,
        reason: 'Modified a path outside owned_paths',
      });
    }
  }

  return { out_of_scope_edits: outOfScopeEdits };
}

export async function applyWorktreePatch({ repoRoot, patchPath }) {
  if (!fs.existsSync(patchPath)) {
    return { applied: false, error: `Patch file not found: ${patchPath}` };
  }
  const content = fs.readFileSync(patchPath, 'utf8');
  if (!content.trim()) {
    return { applied: true, diff_stat: '(empty patch — nothing to apply)' };
  }

  try {
    await runGit(['apply', '--check', patchPath], repoRoot);
  } catch (err) {
    return {
      applied: false,
      error: `git apply --check failed: ${err.stderr || err.message}`,
    };
  }

  await runGit(['apply', patchPath], repoRoot);
  let diffStat = '';
  try {
    const { stdout } = await runGit(['diff', '--stat'], repoRoot);
    diffStat = stdout.trim();
  } catch {
    diffStat = '';
  }
  return { applied: true, diff_stat: diffStat };
}

export async function cleanupWorktree({ repoRoot, worktreePath, branchName }) {
  const errors = [];
  if (worktreePath && fs.existsSync(worktreePath)) {
    try {
      await runGit(['worktree', 'remove', '--force', worktreePath], repoRoot);
    } catch (err) {
      errors.push(`worktree remove: ${err.stderr || err.message}`);
    }
  }
  if (branchName && repoRoot) {
    try {
      await runGit(['branch', '-D', branchName], repoRoot);
    } catch (err) {
      errors.push(`branch -D: ${err.stderr || err.message}`);
    }
  }
  return {
    cleaned: errors.length === 0,
    errors,
  };
}
