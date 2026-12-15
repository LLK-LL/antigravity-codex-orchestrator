import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const RESERVED_CONV_IDS = new Set(['default', 'all', 'lifetime', 'app', '__legacy__']);
const MIN_VALID_EPOCH_MS = 1_000_000_000_000;
const MAX_CONVERSATIONS = 64;
const MAX_CHILD_MAP = 128;
const MAX_PENDING_DISPATCHES = 32;
const PENDING_DISPATCH_TTL_MS = 60_000;
const CONSUMED_DISPATCH_MAX = 128;
const HOOK_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000;
const BURST_WINDOW_MS = 250;
const MIN_CHECK_INTERVAL_MS = 250;

export function sanitizeConversationId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return '';
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return '';
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return '';
  if (RESERVED_CONV_IDS.has(trimmed.toLowerCase())) return '';
  return trimmed;
}

export function extractConversationIdFromMeta(callMeta) {
  if (!callMeta || typeof callMeta !== 'object') return '';
  const meta = callMeta.meta && typeof callMeta.meta === 'object' ? callMeta.meta : null;
  const candidates = [
    meta?.rootConversationId,
    meta?.parentConversationId,
    meta?.conversationId,
    meta?.sessionId,
    callMeta.sessionId,
  ];
  for (const cand of candidates) {
    const clean = sanitizeConversationId(cand);
    if (clean) return clean;
  }
  return '';
}

function unescapePbtxtString(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const bytes = [];
  const pushUtf8 = (str) => {
    const buf = Buffer.from(str, 'utf8');
    for (let j = 0; j < buf.length; j += 1) bytes.push(buf[j]);
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      pushUtf8(ch);
      continue;
    }
    if (i + 1 >= raw.length) {
      pushUtf8('\\');
      break;
    }
    const next = raw[i + 1];
    // Octal escape \OOO (1 to 3 octal digits) - protobuf text format encodes UTF-8 bytes as octal
    if (next >= '0' && next <= '7') {
      let oct = next;
      let consumed = 1;
      for (let k = 2; k <= 3 && i + k < raw.length; k += 1) {
        const d = raw[i + k];
        if (d >= '0' && d <= '7') {
          oct += d;
          consumed += 1;
        } else {
          break;
        }
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff);
      i += consumed;
      continue;
    }
    if (next === 'x' && i + 3 < raw.length && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      bytes.push(Number.parseInt(raw.slice(i + 2, i + 4), 16) & 0xff);
      i += 3;
      continue;
    }
    if (next === 'u' && i + 5 < raw.length && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      const cp = Number.parseInt(raw.slice(i + 2, i + 6), 16);
      pushUtf8(String.fromCharCode(cp));
      i += 5;
      continue;
    }
    i += 1;
    switch (next) {
      case 'n':
        pushUtf8('\n');
        break;
      case 'r':
        pushUtf8('\r');
        break;
      case 't':
        pushUtf8('\t');
        break;
      case '\\':
        pushUtf8('\\');
        break;
      case '"':
        pushUtf8('"');
        break;
      case "'":
        pushUtf8("'");
        break;
      default:
        pushUtf8(next);
        break;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Parse top-level `title`, `archived`, and `last_user_view_time` from an Antigravity `.pbtxt` file.
 * Ignores nested submessages (such as `side_question_titles`) and `#` comments.
 */
export function parsePbtxtAnnotation(rawText) {
  if (typeof rawText !== 'string' || !rawText) {
    return { title: '', archived: false, viewMs: 0 };
  }

  let title = '';
  let archived = false;
  let viewMs = 0;

  let depth = 0;
  let quote = '';
  let escaped = false;
  let inComment = false;
  let token = '';
  let lastTopKey = '';
  let expectColonForKey = false;
  let captureTitleString = false;
  let titleBuf = '';
  let captureViewBlock = false;
  let viewBlockBuf = '';

  const flushToken = () => {
    if (!token) return;
    if (depth === 0) {
      if (lastTopKey === 'archived' && !expectColonForKey) {
        if (token === 'true') archived = true;
        else if (token === 'false') archived = false;
        lastTopKey = '';
      } else if (token === 'title' || token === 'archived' || token === 'last_user_view_time') {
        lastTopKey = token;
        expectColonForKey = true;
      } else {
        lastTopKey = '';
        expectColonForKey = false;
      }
    }
    token = '';
  };

  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i];
    if (inComment) {
      if (ch === '\n' || ch === '\r') inComment = false;
      continue;
    }
    if (quote) {
      if (escaped) {
        if (captureTitleString) titleBuf += '\\' + ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = '';
        if (captureTitleString) {
          title = unescapePbtxtString(titleBuf).trim();
          captureTitleString = false;
          titleBuf = '';
          lastTopKey = '';
        }
      } else if (captureTitleString) {
        titleBuf += ch;
      }
      continue;
    }
    if (ch === '#') {
      flushToken();
      inComment = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushToken();
      quote = ch;
      if (depth === 0 && lastTopKey === 'title' && !expectColonForKey) {
        captureTitleString = true;
        titleBuf = '';
      } else if (depth === 0) {
        lastTopKey = '';
        expectColonForKey = false;
      }
      continue;
    }
    if (ch === '{' || ch === '<') {
      flushToken();
      if (depth === 0 && lastTopKey === 'last_user_view_time') {
        captureViewBlock = true;
        viewBlockBuf = '';
        lastTopKey = '';
        expectColonForKey = false;
      } else if (depth === 0) {
        lastTopKey = '';
        expectColonForKey = false;
      }
      depth += 1;
      continue;
    }
    if (ch === '}' || ch === '>') {
      flushToken();
      if (depth > 0) depth -= 1;
      if (depth === 0 && captureViewBlock) {
        captureViewBlock = false;
        const secMatch = viewBlockBuf.match(/(?:^|[\s;,])seconds\s*:\s*(-?\d+)(?=$|[\s;,}])/i);
        const nanoMatch = viewBlockBuf.match(/(?:^|[\s;,])nanos\s*:\s*(\d+)(?=$|[\s;,}])/i);
        const sec = secMatch ? Number(secMatch[1]) : 0;
        const nanos = nanoMatch ? Number(nanoMatch[1]) : 0;
        if (Number.isFinite(sec) && sec > 0) {
          const safeNanos = Number.isFinite(nanos) && nanos >= 0 && nanos < 1_000_000_000 ? nanos : 0;
          const ms = Math.floor(sec * 1000 + Math.floor(safeNanos / 1_000_000));
          if (ms >= MIN_VALID_EPOCH_MS) {
            viewMs = ms;
          }
        }
        viewBlockBuf = '';
      }
      continue;
    }

    if (captureViewBlock) {
      viewBlockBuf += ch;
    }

    if (ch === ':') {
      flushToken();
      if (depth === 0 && expectColonForKey) {
        expectColonForKey = false;
      }
      continue;
    }

    if (/\s/.test(ch) || ch === ',' || ch === ';') {
      flushToken();
      continue;
    }

    token += ch;
  }
  flushToken();

  return { title, archived, viewMs };
}

function emptyHostContext() {
  return {
    last_active_conversation_id: '',
    last_active_at: '',
    conversations: {},
    child_to_root: {},
    pending_dispatches: [],
  };
}

export function readHostContextFile(stateDir) {
  if (!stateDir) return emptyHostContext();
  const target = path.join(stateDir, 'host-context.json');
  try {
    if (!fs.existsSync(target)) return emptyHostContext();
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyHostContext();
    return {
      last_active_conversation_id: sanitizeConversationId(parsed.last_active_conversation_id || ''),
      last_active_at: typeof parsed.last_active_at === 'string' ? parsed.last_active_at : '',
      conversations:
        parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)
          ? parsed.conversations
          : {},
      child_to_root:
        parsed.child_to_root && typeof parsed.child_to_root === 'object' && !Array.isArray(parsed.child_to_root)
          ? parsed.child_to_root
          : {},
      pending_dispatches: Array.isArray(parsed.pending_dispatches) ? parsed.pending_dispatches : [],
    };
  } catch {
    return emptyHostContext();
  }
}

function pruneHostContext(ctx, nowMs = Date.now()) {
  const convEntries = Object.entries(ctx.conversations || {});
  if (convEntries.length > MAX_CONVERSATIONS) {
    convEntries.sort((a, b) => (b[1]?.last_seen_at || '').localeCompare(a[1]?.last_seen_at || ''));
    ctx.conversations = Object.fromEntries(convEntries.slice(0, MAX_CONVERSATIONS));
  }

  const childEntries = Object.entries(ctx.child_to_root || {});
  if (childEntries.length > MAX_CHILD_MAP) {
    ctx.child_to_root = Object.fromEntries(childEntries.slice(-MAX_CHILD_MAP));
  }

  const cutoff = nowMs - PENDING_DISPATCH_TTL_MS;
  const pending = (Array.isArray(ctx.pending_dispatches) ? ctx.pending_dispatches : []).filter(
    (d) => d && typeof d === 'object' && Number(d.ts) >= cutoff && sanitizeConversationId(d.conversation_id),
  );
  ctx.pending_dispatches = pending.slice(-MAX_PENDING_DISPATCHES);
  return ctx;
}

export function writeHostContextUpdate(stateDir, updater) {
  if (!stateDir || typeof updater !== 'function') return null;
  fs.mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, 'host-context.json');
  const current = readHostContextFile(stateDir);
  const next = updater(current) || current;
  pruneHostContext(next);

  const content = JSON.stringify(next, null, 2);
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    if (err && (err.code === 'EPERM' || err.code === 'EXDEV')) {
      fs.writeFileSync(target, content, 'utf8');
    } else {
      throw err;
    }
  }
  return next;
}

function normalizePathCompare(p) {
  if (!p || typeof p !== 'string') return '';
  try {
    const resolved = path.resolve(p.trim());
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return '';
  }
}

export class HostConversationTracker {
  constructor({ stateDir, annotationsDir = null, onActiveChange = null, env = process.env } = {}) {
    this.stateDir = stateDir;
    this.env = env || {};
    this.onActiveChange = typeof onActiveChange === 'function' ? onActiveChange : null;
    this.annotationsDir = this._resolveAnnotationsDir(annotationsDir);

    this._fileCache = new Map(); // fullPath -> { convId, mtimeMs, size, viewMs, title, archived }
    this._dirtyFiles = new Set();
    this._needsFullRescan = true;
    this._lastCheckMs = 0;
    this._lastSelectedConvId = '';
    this._lastProcessedBurstMaxViewMs = 0;

    this._consumedDispatchIds = new Set();
    this._watcher = null;
    this._watcherTimer = null;
    this._closed = false;

    this._startWatcher();
  }

  _resolveAnnotationsDir(explicit) {
    const raw = explicit !== null && explicit !== undefined ? explicit : this.env?.CODEX_MCP_ANNOTATIONS_DIR;
    if (raw === 'none' || raw === false) return null;
    if (typeof raw === 'string' && raw.trim()) {
      return path.resolve(raw.trim());
    }
    if (!this.stateDir) return null;
    return path.join(path.dirname(path.resolve(this.stateDir)), 'annotations');
  }

  _startWatcher() {
    if (this._closed || !this.annotationsDir || this._watcher) return;
    if (!fs.existsSync(this.annotationsDir)) return;
    try {
      const watcher = fs.watch(this.annotationsDir, { persistent: false }, (event, filename) => {
        if (this._closed) return;
        if (event === 'rename' && filename && (path.isAbsolute(filename) || filename === path.basename(this.annotationsDir))) {
          this._needsFullRescan = true;
        } else if (typeof filename === 'string' && filename.endsWith('.pbtxt')) {
          this._dirtyFiles.add(filename);
        } else {
          this._needsFullRescan = true;
        }
        if (this.onActiveChange) {
          if (this._watcherTimer) clearTimeout(this._watcherTimer);
          this._watcherTimer = setTimeout(() => {
            this._watcherTimer = null;
            if (!this._closed) this.onActiveChange();
          }, 50);
          this._watcherTimer.unref();
        }
      });
      watcher.on('error', () => {
        this._stopWatcher();
        this._needsFullRescan = true;
      });
      this._watcher = watcher;
    } catch {
      this._watcher = null;
    }
  }

  _stopWatcher() {
    if (this._watcher) {
      try {
        this._watcher.close();
      } catch {
        // ignore
      }
      this._watcher = null;
    }
  }

  close() {
    this._closed = true;
    if (this._watcherTimer) {
      clearTimeout(this._watcherTimer);
      this._watcherTimer = null;
    }
    this._stopWatcher();
  }

  _refreshSinglePbtxt(name) {
    if (!this.annotationsDir || typeof name !== 'string' || !name.endsWith('.pbtxt')) return;
    const base = path.basename(name);
    if (base !== name) return;
    const convId = sanitizeConversationId(base.slice(0, -6));
    if (!convId) return;

    const fullPath = path.join(this.annotationsDir, base);
    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      this._fileCache.delete(fullPath);
      return;
    }
    if (!st.isFile() || st.size <= 0) {
      this._fileCache.delete(fullPath);
      return;
    }
    const existing = this._fileCache.get(fullPath);
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      return;
    }
    try {
      const raw = fs.readFileSync(fullPath, 'utf8');
      const parsed = parsePbtxtAnnotation(raw);
      this._fileCache.set(fullPath, {
        convId,
        mtimeMs: st.mtimeMs,
        size: st.size,
        viewMs: parsed.viewMs,
        title: parsed.title,
        archived: parsed.archived,
      });
    } catch {
      // ignore transient read errors
    }
  }

  _syncAnnotationsCache({ force = false } = {}) {
    if (!this.annotationsDir) return;
    if (!fs.existsSync(this.annotationsDir)) return;
    if (!this._watcher) this._startWatcher();

    const nowMs = Date.now();
    if (!force && this._dirtyFiles.size === 0 && !this._needsFullRescan && nowMs - this._lastCheckMs < MIN_CHECK_INTERVAL_MS) {
      return;
    }
    this._lastCheckMs = nowMs;

    if (this._needsFullRescan || !this._watcher) {
      this._needsFullRescan = false;
      this._dirtyFiles.clear();
      let entries;
      try {
        entries = fs.readdirSync(this.annotationsDir);
      } catch {
        return;
      }
      const present = new Set();
      for (const name of entries) {
        if (!name.endsWith('.pbtxt')) continue;
        present.add(path.join(this.annotationsDir, name));
        this._refreshSinglePbtxt(name);
      }
      for (const cachedPath of this._fileCache.keys()) {
        if (!present.has(cachedPath)) this._fileCache.delete(cachedPath);
      }
      return;
    }

    if (this._dirtyFiles.size > 0) {
      const dirty = Array.from(this._dirtyFiles);
      this._dirtyFiles.clear();
      for (const name of dirty) {
        this._refreshSinglePbtxt(name);
      }
    }
  }

  _selectLatestFromAnnotations(hostCtx = null) {
    this._syncAnnotationsCache();
    if (this._fileCache.size === 0) return null;

    const childMap = hostCtx?.child_to_root || {};
    const candidates = [];
    for (const entry of this._fileCache.values()) {
      if (!entry || entry.archived || !entry.viewMs || entry.viewMs <= 0) continue;
      if (childMap[entry.convId] && childMap[entry.convId] !== entry.convId) continue;
      candidates.push(entry);
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      if (b.viewMs !== a.viewMs) return b.viewMs - a.viewMs;
      return b.mtimeMs - a.mtimeMs;
    });

    const maxViewMs = candidates[0].viewMs;
    const burst = [];
    for (const entry of candidates) {
      if (maxViewMs - entry.viewMs <= BURST_WINDOW_MS) {
        burst.push(entry);
      } else {
        break;
      }
    }
    if (burst.length === 0) return null;

    let pool = burst;
    const isNewBurst = maxViewMs > this._lastProcessedBurstMaxViewMs;
    if (burst.length >= 2 && this._lastSelectedConvId && isNewBurst) {
      const arriving = burst.filter((e) => e.convId !== this._lastSelectedConvId);
      if (arriving.length > 0) {
        pool = arriving;
      }
    }

    const chosen = pool[0];
    this._lastSelectedConvId = chosen.convId;
    if (maxViewMs > this._lastProcessedBurstMaxViewMs) {
      this._lastProcessedBurstMaxViewMs = maxViewMs;
    }

    return {
      conversation_id: chosen.convId,
      title: chosen.title || '',
      view_ms: chosen.viewMs,
    };
  }

  normalizeToRoot(conversationId, hostCtx = null) {
    const clean = sanitizeConversationId(conversationId);
    if (!clean) return '';
    const ctx = hostCtx || readHostContextFile(this.stateDir);
    const mapped = sanitizeConversationId(ctx.child_to_root?.[clean] || '');
    return mapped || clean;
  }

  getTitle(conversationId, hostCtx = null) {
    const clean = sanitizeConversationId(conversationId);
    if (!clean) return '';

    if (this.annotationsDir) {
      const fullPath = path.join(this.annotationsDir, `${clean}.pbtxt`);
      if (!this._fileCache.has(fullPath) && fs.existsSync(fullPath)) {
        this._refreshSinglePbtxt(`${clean}.pbtxt`);
      }
      const cached = this._fileCache.get(fullPath);
      if (cached?.title) return cached.title;
    }

    const ctx = hostCtx || readHostContextFile(this.stateDir);
    return ctx.conversations?.[clean]?.title || '';
  }

  getActiveConversation({ callMeta = null, explicitConversationId = null } = {}) {
    const hostCtx = readHostContextFile(this.stateDir);

    const explicit = this.normalizeToRoot(explicitConversationId, hostCtx);
    if (explicit) {
      return {
        conversation_id: explicit,
        title: this.getTitle(explicit, hostCtx),
        source: 'explicit',
      };
    }

    const fromMeta = this.normalizeToRoot(extractConversationIdFromMeta(callMeta), hostCtx);
    if (fromMeta) {
      return {
        conversation_id: fromMeta,
        title: this.getTitle(fromMeta, hostCtx),
        source: 'mcp_meta',
      };
    }

    const fromEnv = this.normalizeToRoot(
      this.env?.ANTIGRAVITY_ROOT_CONVERSATION_ID || this.env?.ANTIGRAVITY_CONVERSATION_ID || '',
      hostCtx,
    );
    if (fromEnv) {
      return {
        conversation_id: fromEnv,
        title: this.getTitle(fromEnv, hostCtx),
        source: 'env',
      };
    }

    const fromAnnotations = this._selectLatestFromAnnotations(hostCtx);
    if (fromAnnotations) {
      return {
        conversation_id: fromAnnotations.conversation_id,
        title: fromAnnotations.title || this.getTitle(fromAnnotations.conversation_id, hostCtx),
        source: 'annotations',
        view_ms: fromAnnotations.view_ms,
      };
    }

    const hookConv = this.normalizeToRoot(hostCtx.last_active_conversation_id, hostCtx);
    if (hookConv) {
      const lastAt = Date.parse(hostCtx.last_active_at || '');
      if (!Number.isFinite(lastAt) || Date.now() - lastAt <= HOOK_CONTEXT_TTL_MS) {
        return {
          conversation_id: hookConv,
          title: this.getTitle(hookConv, hostCtx),
          source: 'hook_context',
        };
      }
    }

    return null;
  }

  _consumePendingDispatch(hostCtx, { toolName = '', cwd = '', keyText = '' } = {}) {
    const nowMs = Date.now();
    const list = Array.isArray(hostCtx?.pending_dispatches) ? hostCtx.pending_dispatches : [];
    const normCwd = normalizePathCompare(cwd);
    const keyHead = typeof keyText === 'string' ? keyText.trim().slice(0, 60).toLowerCase() : '';

    let best = null;
    let bestScore = -1;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i];
      if (!item || !item.id || this._consumedDispatchIds.has(item.id)) continue;
      if (nowMs - Number(item.ts || 0) > 30_000) continue;
      if (!sanitizeConversationId(item.conversation_id)) continue;

      let score = 0;
      if (toolName && item.tool_name === toolName) score += 4;
      else if (item.tool_name && toolName && item.tool_name !== toolName) continue;

      if (normCwd && item.cwd && normalizePathCompare(item.cwd) === normCwd) score += 2;
      if (keyHead && item.key_text && item.key_text.toLowerCase().includes(keyHead.slice(0, 24))) score += 2;

      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }

    if (!best) return '';
    this._consumedDispatchIds.add(best.id);
    if (this._consumedDispatchIds.size > CONSUMED_DISPATCH_MAX) {
      const oldest = this._consumedDispatchIds.values().next().value;
      if (oldest !== undefined) this._consumedDispatchIds.delete(oldest);
    }
    return this.normalizeToRoot(best.conversation_id, hostCtx);
  }

  resolveDispatchConversation({
    explicitConversationId = null,
    callMeta = null,
    toolName = '',
    cwd = '',
    keyText = '',
    parentConversationId = null,
  } = {}) {
    const hostCtx = readHostContextFile(this.stateDir);

    const explicit = this.normalizeToRoot(explicitConversationId, hostCtx);
    if (explicit) {
      return { conversation_id: explicit, title: this.getTitle(explicit, hostCtx) || null, source: 'explicit' };
    }

    const fromMeta = this.normalizeToRoot(extractConversationIdFromMeta(callMeta), hostCtx);
    if (fromMeta) {
      return { conversation_id: fromMeta, title: this.getTitle(fromMeta, hostCtx) || null, source: 'mcp_meta' };
    }

    const fromPending = this._consumePendingDispatch(hostCtx, { toolName, cwd, keyText });
    if (fromPending) {
      return { conversation_id: fromPending, title: this.getTitle(fromPending, hostCtx) || null, source: 'pending_dispatch' };
    }

    const fromEnv = this.normalizeToRoot(
      this.env?.ANTIGRAVITY_ROOT_CONVERSATION_ID || this.env?.ANTIGRAVITY_CONVERSATION_ID || '',
      hostCtx,
    );
    if (fromEnv) {
      return { conversation_id: fromEnv, title: this.getTitle(fromEnv, hostCtx) || null, source: 'env' };
    }

    const fromAnnotations = this._selectLatestFromAnnotations(hostCtx);
    if (fromAnnotations) {
      return {
        conversation_id: fromAnnotations.conversation_id,
        title: fromAnnotations.title || this.getTitle(fromAnnotations.conversation_id, hostCtx) || null,
        source: 'annotations',
      };
    }

    const fromParent = this.normalizeToRoot(parentConversationId, hostCtx);
    if (fromParent) {
      return { conversation_id: fromParent, title: this.getTitle(fromParent, hostCtx) || null, source: 'parent' };
    }

    return { conversation_id: null, title: null, source: 'none' };
  }
}
