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

async function runReadOnlyGit(args, cwd) {
  return runGit(['--no-optional-locks', '-c', 'core.quotepath=false', ...args], cwd);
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

export async function inspectRepo(cwd, { includeStatus = true } = {}) {
  try {
    const { stdout: topOut } = await runReadOnlyGit(['rev-parse', '--show-toplevel'], cwd);
    const repoRoot = path.resolve(topOut.trim());
    let headCommit = null;
    try {
      const { stdout: headOut } = await runReadOnlyGit(['rev-parse', 'HEAD'], repoRoot);
      headCommit = headOut.trim();
    } catch {
      headCommit = null;
    }

    let branch = null;
    try {
      const { stdout: branchOut } = await runReadOnlyGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
      branch = branchOut.trim();
    } catch {
      branch = null;
    }

    if (!includeStatus) {
      return {
        is_git_repo: true,
        repo_root: repoRoot,
        head_commit: headCommit,
        branch,
        dirty_files: [],
        dirty_snapshot: null,
      };
    }

    const { stdout: statusOut } = await runReadOnlyGit(['status', '--porcelain=v1', '-uall'], repoRoot);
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

export async function createDirtyTrackedSnapshot(repoRoot) {
  try {
    const { stdout: stashOut } = await runGit(['stash', 'create'], repoRoot);
    const sha = stashOut.trim();
    return sha || null;
  } catch {
    return null;
  }
}

export async function createWorktree({
  repoRoot,
  stateDir,
  jobId,
  baseRef = 'HEAD',
  baseMode = 'head',
  precomputedDirtySnapshot = null,
}) {
  const worktreesRoot = path.join(stateDir, 'worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, jobId);
  const branchName = `codex-orch/${jobId}`;

  let effectiveBaseRef = baseRef || 'HEAD';
  let dirtySnapshotCommit = null;
  let effectiveBaseMode = baseMode === 'dirty_tracked' ? 'dirty_tracked' : 'head';

  if (effectiveBaseMode === 'dirty_tracked' && effectiveBaseRef === 'HEAD') {
    const sha =
      typeof precomputedDirtySnapshot === 'string' && precomputedDirtySnapshot.trim()
        ? precomputedDirtySnapshot.trim()
        : await createDirtyTrackedSnapshot(repoRoot);
    if (sha) {
      effectiveBaseRef = sha;
      dirtySnapshotCommit = sha;
    } else {
      effectiveBaseMode = 'head';
    }
  }

  await runGit(['worktree', 'add', '-b', branchName, worktreePath, effectiveBaseRef], repoRoot);

  let baseCommit = null;
  try {
    const { stdout } = await runGit(['rev-parse', 'HEAD'], worktreePath);
    baseCommit = stdout.trim();
  } catch {
    baseCommit = null;
  }

  if (baseCommit) {
    await runGit(['config', '--local', `branch.${branchName}.codexBaseCommit`, baseCommit], repoRoot).catch(() => {});
  }

  return {
    worktree_path: worktreePath,
    branch_name: branchName,
    base_commit: baseCommit,
    base_mode: effectiveBaseMode,
    dirty_snapshot_commit: dirtySnapshotCommit,
  };
}

export const MAX_UNTRACKED_DIFF_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_PATCH_BYTES = 2 * 1024 * 1024;
export const MAX_UNTRACKED_FILES_IN_PATCH = 50;

function buildUntrackedUnifiedDiff(relPath, absPath, maxFileBytes = MAX_UNTRACKED_DIFF_FILE_BYTES) {
  let content;
  try {
    const stat = fs.statSync(absPath);
    if (stat.size > maxFileBytes) {
      return [
        `diff --git a/${relPath} b/${relPath}`,
        'new file mode 100644',
        `# Skipped inline diff: file size (${stat.size} bytes) exceeds ${maxFileBytes} byte cap`,
        '',
      ].join('\n');
    }
    const buf = fs.readFileSync(absPath);
    // Skip binary files
    if (buf.includes(0)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath} added\n`;
    }
    if (buf.length === 0) {
      return [
        `diff --git a/${relPath} b/${relPath}`,
        'new file mode 100644',
        'index 0000000..e69de29',
        '',
      ].join('\n');
    }
    content = buf.toString('utf8');
  } catch {
    return '';
  }

  const hasTrailingNewline = content.endsWith('\n');
  const lines = content.split(/\r?\n/);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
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
    ...(hasTrailingNewline ? [] : ['\\ No newline at end of file']),
    '',
  ].join('\n');
}

function unescapeGitQuotedPath(quoted) {
  const bytes = [];
  for (let i = 0; i < quoted.length; i += 1) {
    const ch = quoted[i];
    if (ch === '\\' && i + 1 < quoted.length) {
      const next = quoted[i + 1];
      if (next >= '0' && next <= '7') {
        const octMatch = quoted.slice(i + 1, i + 4).match(/^[0-7]{1,3}/);
        if (octMatch) {
          bytes.push(Number.parseInt(octMatch[0], 8));
          i += octMatch[0].length;
          continue;
        }
      }
      const escMap = { n: 10, r: 13, t: 9, b: 8, f: 12, a: 7, v: 11, '\\': 92, '"': 34 };
      if (Object.prototype.hasOwnProperty.call(escMap, next)) {
        bytes.push(escMap[next]);
        i += 1;
        continue;
      }
      bytes.push(...Buffer.from(next, 'utf8'));
      i += 1;
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parsePorcelainLine(line) {
  const code = line.slice(0, 2);
  let filePath = line.slice(3).trim();
  let oldPath = null;
  if (filePath.includes(' -> ')) {
    const parts = filePath.split(' -> ');
    oldPath = parts[0].trim();
    filePath = parts.pop().trim();
    if (oldPath.startsWith('"') && oldPath.endsWith('"')) {
      oldPath = unescapeGitQuotedPath(oldPath.slice(1, -1));
    }
  }
  if (filePath.startsWith('"') && filePath.endsWith('"')) {
    filePath = unescapeGitQuotedPath(filePath.slice(1, -1));
  }
  let action = 'modified';
  if (code === '??' || code.includes('A')) action = 'created';
  else if (code.includes('D')) action = 'deleted';
  else if (code.includes('R')) action = 'renamed';
  return { code, path: toPosix(filePath), ...(oldPath ? { oldPath: toPosix(oldPath) } : {}), action };
}

async function runChunkedGitDiff(subArgs, cwd, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return '';
  const CHUNK_SIZE = 80;
  const chunks = [];
  for (let i = 0; i < paths.length; i += CHUNK_SIZE) {
    const slice = paths.slice(i, i + CHUNK_SIZE);
    const { stdout } = await runReadOnlyGit([...subArgs, '--', ...slice], cwd);
    if (stdout) chunks.push(stdout);
  }
  return chunks.join(subArgs.includes('--stat') ? '\n' : '');
}

export async function captureChanges({
  cwd,
  baseCommit = null,
  baselineDirtyFiles = [],
  baselineDirtySnapshot = null,
  maxFileBytes = MAX_UNTRACKED_DIFF_FILE_BYTES,
  maxTotalPatchBytes = MAX_TOTAL_PATCH_BYTES,
}) {
  const repoInfo = await inspectRepo(cwd, { includeStatus: false });
  if (!repoInfo.is_git_repo) {
    return {
      is_git_repo: false,
      changed_files: [],
      diff_stat: '',
      patch_text: '',
      patch_truncated: false,
      skipped_untracked_inline_count: 0,
      head_commit: null,
    };
  }

  const repoRoot = repoInfo.repo_root;
  let effectiveBaseCommit = baseCommit || null;
  if (!effectiveBaseCommit && repoInfo.branch && repoInfo.branch.startsWith('codex-orch/')) {
    try {
      const { stdout } = await runReadOnlyGit(['config', '--local', '--get', `branch.${repoInfo.branch}.codexBaseCommit`], repoRoot);
      const val = stdout.trim();
      if (val) effectiveBaseCommit = val;
    } catch {
      // ignore missing config
    }
  }

  const { stdout: statusOut } = await runReadOnlyGit(['status', '--porcelain=v1', '-uall'], repoRoot);
  const parsed = statusOut
    .split(/\r?\n/)
    .filter(Boolean)
    .map(parsePorcelainLine);

  const hasBaseline = Boolean(baselineDirtySnapshot) || baselineDirtyFiles.length > 0;
  const baselineSet = new Set(baselineDirtyFiles.map(toPosix));
  const changedItems = parsed.filter((item) => {
    if (baselineDirtySnapshot) {
      const prev = baselineDirtySnapshot[item.path];
      if (!prev) return true;
      const cur = statDirtyEntry(repoRoot, item);
      return cur.code !== prev.code || cur.missing !== prev.missing || cur.size !== prev.size || cur.mtimeMs !== prev.mtimeMs;
    }
    return !baselineSet.has(item.path);
  });

  const hasWorktreeCommits = Boolean(effectiveBaseCommit && repoInfo.head_commit && effectiveBaseCommit !== repoInfo.head_commit);
  if (hasWorktreeCommits) {
    try {
      const { stdout: nameStatusOut } = await runReadOnlyGit(['diff', '--name-status', effectiveBaseCommit], repoRoot);
      const existingPaths = new Set(changedItems.map((i) => i.path));
      for (const line of nameStatusOut.split(/\r?\n/).filter(Boolean)) {
        const cols = line.split('\t');
        const st = cols[0] || 'M';
        const p = toPosix(cols[cols.length - 1] || '');
        if (!p || existingPaths.has(p)) continue;
        existingPaths.add(p);
        let action = 'modified';
        if (st.startsWith('A')) action = 'created';
        else if (st.startsWith('D')) action = 'deleted';
        else if (st.startsWith('R')) action = 'renamed';
        changedItems.push({ code: st, path: p, action });
      }
    } catch {
      // ignore name-status errors
    }
  }

  const changedFiles = changedItems.map(({ path: p, action }) => ({ path: p, action }));

  if (changedFiles.length === 0) {
    return {
      is_git_repo: true,
      changed_files: [],
      diff_stat: '',
      patch_text: '',
      patch_truncated: false,
      skipped_untracked_inline_count: 0,
      head_commit: repoInfo.head_commit,
    };
  }

  const changedTrackedPaths = [];
  for (const item of changedItems) {
    if (item.code === '??') continue;
    changedTrackedPaths.push(item.path);
    if (item.oldPath && item.oldPath !== item.path) {
      changedTrackedPaths.push(item.oldPath);
    }
  }
  let diffStat = '';
  let patchText = '';
  let patchTruncated = false;

  if (hasWorktreeCommits) {
    try {
      diffStat = (await runReadOnlyGit(['diff', '--stat', effectiveBaseCommit], repoRoot)).stdout.trim();
    } catch {
      diffStat = '';
    }
    try {
      patchText = (await runReadOnlyGit(['diff', effectiveBaseCommit], repoRoot)).stdout;
    } catch {
      patchText = '';
    }
  } else if (changedTrackedPaths.length > 0) {
    if (repoInfo.head_commit) {
      try {
        diffStat = hasBaseline
          ? (await runChunkedGitDiff(['diff', '--stat', 'HEAD'], repoRoot, changedTrackedPaths)).trim()
          : (await runReadOnlyGit(['diff', '--stat', 'HEAD'], repoRoot)).stdout.trim();
      } catch {
        diffStat = '';
      }

      try {
        patchText = hasBaseline
          ? await runChunkedGitDiff(['diff', 'HEAD'], repoRoot, changedTrackedPaths)
          : (await runReadOnlyGit(['diff', 'HEAD'], repoRoot)).stdout;
      } catch {
        patchText = '';
      }
    } else {
      try {
        const cachedStat = hasBaseline
          ? (await runChunkedGitDiff(['diff', '--cached', '--stat'], repoRoot, changedTrackedPaths)).trim()
          : (await runReadOnlyGit(['diff', '--cached', '--stat'], repoRoot)).stdout.trim();
        const workStat = hasBaseline
          ? (await runChunkedGitDiff(['diff', '--stat'], repoRoot, changedTrackedPaths)).trim()
          : (await runReadOnlyGit(['diff', '--stat'], repoRoot)).stdout.trim();
        diffStat = [cachedStat, workStat].filter(Boolean).join('\n');
      } catch {
        diffStat = '';
      }
      try {
        const cachedPatch = hasBaseline
          ? await runChunkedGitDiff(['diff', '--cached'], repoRoot, changedTrackedPaths)
          : (await runReadOnlyGit(['diff', '--cached'], repoRoot)).stdout;
        const workPatch = hasBaseline
          ? await runChunkedGitDiff(['diff'], repoRoot, changedTrackedPaths)
          : (await runReadOnlyGit(['diff'], repoRoot)).stdout;
        patchText = [cachedPatch, workPatch].filter(Boolean).join('');
      } catch {
        patchText = '';
      }
    }
  }

  if (Buffer.byteLength(patchText, 'utf8') > maxTotalPatchBytes) {
    const sliced = Buffer.from(patchText, 'utf8').subarray(0, maxTotalPatchBytes).toString('utf8');
    patchText = `${sliced}\n# [codex-orchestrator] patch truncated at ${maxTotalPatchBytes} byte cap\n`;
    patchTruncated = true;
  }

  // Append untracked files (only those newly created/modified in this turn) with size & count caps
  const changedPathSet = new Set(changedFiles.map((f) => f.path));
  const untracked = parsed.filter((item) => item.code === '??' && changedPathSet.has(item.path));
  let skippedUntrackedInlineCount = 0;
  if (untracked.length > 0) {
    const untrackedDiffs = [];
    const untrackedStats = [];
    let runningBytes = Buffer.byteLength(patchText, 'utf8');
    let inlinedCount = 0;

    for (const item of untracked) {
      const abs = path.join(repoRoot, item.path);
      let isFile = false;
      try {
        isFile = fs.existsSync(abs) && fs.statSync(abs).isFile();
      } catch {
        isFile = false;
      }
      if (!isFile) continue;

      untrackedStats.push(` ${item.path} (new file)`);

      if (inlinedCount >= MAX_UNTRACKED_FILES_IN_PATCH || runningBytes >= maxTotalPatchBytes) {
        untrackedDiffs.push(
          `diff --git a/${item.path} b/${item.path}\nnew file mode 100644\n# Skipped inline diff: patch cap reached\n`,
        );
        skippedUntrackedInlineCount += 1;
        patchTruncated = true;
        continue;
      }

      const diffBlock = buildUntrackedUnifiedDiff(item.path, abs, maxFileBytes);
      const blockBytes = Buffer.byteLength(diffBlock, 'utf8');
      if (diffBlock.includes('# Skipped inline diff:')) {
        untrackedDiffs.push(diffBlock);
        skippedUntrackedInlineCount += 1;
        patchTruncated = true;
      } else if (runningBytes + blockBytes > maxTotalPatchBytes) {
        untrackedDiffs.push(
          `diff --git a/${item.path} b/${item.path}\nnew file mode 100644\n# Skipped inline diff: total patch cap (${maxTotalPatchBytes} bytes) reached\n`,
        );
        skippedUntrackedInlineCount += 1;
        patchTruncated = true;
      } else {
        untrackedDiffs.push(diffBlock);
        runningBytes += blockBytes;
        inlinedCount += 1;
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
    patch_truncated: patchTruncated,
    skipped_untracked_inline_count: skippedUntrackedInlineCount,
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

export function checkOutOfScope(changedFiles = [], ownedPaths = null, readonlyPaths = []) {
  const outOfScopeEdits = [];
  const isReadOnlyOwned = Array.isArray(ownedPaths) && ownedPaths.length === 0;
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
    if (isReadOnlyOwned) {
      outOfScopeEdits.push({
        path: filePath,
        reason: 'Repository is read-only (owned_paths is empty [])',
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

function isUnrestrictedPattern(pattern) {
  const p = toPosix(pattern).replace(/\/+$/, '');
  return !p || p === '.' || p === '*' || p === '**' || p === '**/*';
}

function segmentsCanIntersect(segA, segB) {
  const a = process.platform === 'win32' ? segA.toLowerCase() : segA;
  const b = process.platform === 'win32' ? segB.toLowerCase() : segB;
  const memo = new Map();
  const dp = (i, j) => {
    if (i === a.length && j === b.length) return true;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i < a.length && a[i] === '*') {
      res = dp(i + 1, j) || (j < b.length && dp(i, j + 1));
    } else if (j < b.length && b[j] === '*') {
      res = dp(i, j + 1) || (i < a.length && dp(i + 1, j));
    } else if (i < a.length && j < b.length) {
      if (a[i] === '?' || b[j] === '?' || a[i] === b[j]) {
        res = dp(i + 1, j + 1);
      }
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

function pathSegmentsCanIntersect(partsA, partsB) {
  const memo = new Map();
  const dp = (i, j) => {
    if (i === partsA.length && j === partsB.length) return true;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);
    let res = false;
    if (i < partsA.length && partsA[i] === '**') {
      res = dp(i + 1, j) || (j < partsB.length && dp(i, j + 1));
    } else if (j < partsB.length && partsB[j] === '**') {
      res = dp(i, j + 1) || (i < partsA.length && dp(i + 1, j));
    } else if (i < partsA.length && j < partsB.length) {
      if (segmentsCanIntersect(partsA[i], partsB[j])) {
        res = dp(i + 1, j + 1);
      }
    }
    memo.set(key, res);
    return res;
  };
  return dp(0, 0);
}

function expandPatternSegments(pattern) {
  const norm = toPosix(pattern).replace(/\/+$/, '');
  const parts = norm ? norm.split('/').filter(Boolean) : [];
  if (!norm.includes('*') && !norm.includes('?')) {
    return [parts, [...parts, '**']];
  }
  return [parts];
}

function patternsOverlap(p1, p2) {
  if (isUnrestrictedPattern(p1) || isUnrestrictedPattern(p2)) return true;
  const v1 = expandPatternSegments(p1);
  const v2 = expandPatternSegments(p2);
  for (const a of v1) {
    for (const b of v2) {
      if (pathSegmentsCanIntersect(a, b)) return true;
    }
  }
  return false;
}

/**
 * Statically detect overlapping owned_paths between concurrent write-capable tasks.
 * Tasks connected by a dependency edge (if reachable map is provided) are skipped.
 */
export function detectOwnedPathOverlaps(tasks = [], { areOrdered = null } = {}) {
  const overlaps = [];
  const writeTasks = tasks.filter((t) => t && t.sandbox !== 'read-only');

  for (let i = 0; i < writeTasks.length; i += 1) {
    for (let j = i + 1; j < writeTasks.length; j += 1) {
      const a = writeTasks[i];
      const b = writeTasks[j];
      if (typeof areOrdered === 'function' && areOrdered(a.id, b.id)) {
        continue;
      }
      const ownedA = Array.isArray(a.owned_paths) ? a.owned_paths : null;
      const ownedB = Array.isArray(b.owned_paths) ? b.owned_paths : null;

      if (ownedA && ownedA.length === 0) continue;
      if (ownedB && ownedB.length === 0) continue;

      if (!ownedA || !ownedB) {
        overlaps.push({
          taskA: a.id,
          taskB: b.id,
          patternA: ownedA ? ownedA.join(', ') : '(unrestricted)',
          patternB: ownedB ? ownedB.join(', ') : '(unrestricted)',
          reason: 'At least one concurrent write task has unrestricted owned_paths',
        });
        continue;
      }

      let found = false;
      for (const pA of ownedA) {
        for (const pB of ownedB) {
          if (patternsOverlap(pA, pB)) {
            overlaps.push({
              taskA: a.id,
              taskB: b.id,
              patternA: pA,
              patternB: pB,
              reason: `Owned path "${pA}" overlaps with "${pB}"`,
            });
            found = true;
            break;
          }
        }
        if (found) break;
      }
    }
  }
  return overlaps;
}

export async function applyWorktreePatch({ repoRoot, patchPath, threeWay = false }) {
  if (!fs.existsSync(patchPath)) {
    return { applied: false, error: `Patch file not found: ${patchPath}` };
  }
  const content = fs.readFileSync(patchPath, 'utf8');
  if (!content.trim()) {
    return { applied: true, diff_stat: '(empty patch — nothing to apply)' };
  }

  let checkPassed = false;
  try {
    await runGit(['apply', '--check', patchPath], repoRoot);
    checkPassed = true;
  } catch (err) {
    if (!threeWay) {
      return {
        applied: false,
        error: `git apply --check failed: ${err.stderr || err.message}`,
      };
    }
  }

  try {
    if (checkPassed) {
      await runGit(['apply', patchPath], repoRoot);
    } else {
      await runGit(['apply', '--3way', patchPath], repoRoot);
    }
  } catch (err) {
    return {
      applied: false,
      error: `git apply${threeWay && !checkPassed ? ' --3way' : ''} failed: ${err.stderr || err.message}`,
    };
  }

  let diffStat = '';
  try {
    const { stdout } = await runGit(['diff', '--stat'], repoRoot);
    diffStat = stdout.trim();
  } catch {
    diffStat = '';
  }
  return { applied: true, diff_stat: diffStat };
}

export function checkBatchPatchConflicts(jobs = []) {
  const fileToJobs = new Map();
  const outOfScopeJobs = [];

  for (const job of jobs) {
    const hostFacts = job.host_facts || {};
    const changed = Array.isArray(hostFacts.changed_files) ? hostFacts.changed_files : [];
    for (const entry of changed) {
      const filePath = typeof entry === 'string' ? entry : entry?.path;
      if (!filePath) continue;
      const norm = process.platform === 'win32' ? toPosix(filePath).toLowerCase() : toPosix(filePath);
      if (!fileToJobs.has(norm)) {
        fileToJobs.set(norm, { displayPath: toPosix(filePath), job_ids: [] });
      }
      const bucket = fileToJobs.get(norm);
      if (!bucket.job_ids.includes(job.job_id)) {
        bucket.job_ids.push(job.job_id);
      }
    }
    if (Array.isArray(hostFacts.out_of_scope_edits) && hostFacts.out_of_scope_edits.length > 0) {
      outOfScopeJobs.push({
        job_id: job.job_id,
        worker_name: job.worker_name || null,
        out_of_scope_edits: hostFacts.out_of_scope_edits,
      });
    }
  }

  const fileConflicts = [];
  for (const entry of fileToJobs.values()) {
    if (entry.job_ids.length > 1) {
      fileConflicts.push({
        path: entry.displayPath,
        job_ids: entry.job_ids,
      });
    }
  }

  return {
    ok: fileConflicts.length === 0 && outOfScopeJobs.length === 0,
    file_conflicts: fileConflicts,
    out_of_scope_jobs: outOfScopeJobs,
  };
}

export async function dryRunBatchWorktreePatches({ repoRoot, jobs = [] }) {
  const targets = jobs.filter((job) => {
    const patchPath = job.patchPath || job.artifacts?.changes_patch;
    if (!patchPath || !fs.existsSync(patchPath)) return false;
    try {
      return Boolean(fs.readFileSync(patchPath, 'utf8').trim());
    } catch {
      return false;
    }
  });
  for (const job of targets) {
    const patchPath = job.patchPath || job.artifacts?.changes_patch;
    try {
      await runGit(['apply', '--check', patchPath], repoRoot);
    } catch (err) {
      return {
        ok: false,
        failed_job_id: job.job_id,
        error: `git apply --check failed for ${job.job_id}: ${err.stderr || err.message}`,
      };
    }
  }
  return { ok: true, checked_jobs: targets.map((j) => j.job_id) };
}

export async function applyBatchWorktreePatches({
  repoRoot,
  jobs = [],
  threeWay = false,
  rollbackOnError = true,
}) {
  const targets = jobs.filter((job) => {
    const patchPath = job.patchPath || job.artifacts?.changes_patch;
    if (!patchPath || !fs.existsSync(patchPath)) return false;
    try {
      return Boolean(fs.readFileSync(patchPath, 'utf8').trim());
    } catch {
      return false;
    }
  });

  if (targets.length === 0) {
    return { applied: true, applied_jobs: [], diff_stat: '(empty patches — nothing to apply)' };
  }

  if (!threeWay) {
    for (const job of targets) {
      const patchPath = job.patchPath || job.artifacts?.changes_patch;
      try {
        await runGit(['apply', '--check', patchPath], repoRoot);
      } catch (err) {
        return {
          applied: false,
          rolled_back: false,
          applied_jobs: [],
          failed_job_id: job.job_id,
          error: `git apply --check failed for ${job.job_id}: ${err.stderr || err.message}`,
        };
      }
    }
  }

  const appliedPatches = [];
  for (const job of targets) {
    const patchPath = job.patchPath || job.artifacts?.changes_patch;
    const res = await applyWorktreePatch({ repoRoot, patchPath, threeWay });
    if (!res.applied) {
      const rollbackErrors = [];
      let rolledBack = false;
      if (rollbackOnError && appliedPatches.length > 0) {
        rolledBack = true;
        for (let i = appliedPatches.length - 1; i >= 0; i -= 1) {
          const prev = appliedPatches[i];
          try {
            await runGit(['apply', '-R', prev.patchPath], repoRoot);
          } catch (rbErr) {
            rollbackErrors.push(`${prev.job_id}: ${rbErr.stderr || rbErr.message}`);
          }
        }
      }
      return {
        applied: false,
        rolled_back: rolledBack,
        rollback_errors: rollbackErrors,
        applied_jobs: [],
        failed_job_id: job.job_id,
        error: `Apply failed for ${job.job_id}: ${res.error}`,
      };
    }
    appliedPatches.push({ job_id: job.job_id, patchPath });
  }

  let diffStat = '';
  try {
    const { stdout } = await runGit(['diff', '--stat'], repoRoot);
    diffStat = stdout.trim();
  } catch {
    diffStat = '';
  }

  return {
    applied: true,
    applied_jobs: appliedPatches.map((p) => p.job_id),
    diff_stat: diffStat,
  };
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
