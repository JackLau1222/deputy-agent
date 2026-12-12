import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { config } from './config.js';
import {
  listSessions as listDshSessions,
  summarizeSession as summarizeDshSession,
  readCompletion as readDshCompletion,
  injectPrompt as injectDshPrompt,
} from './dsh.js';
import { runCliAgent, MODULE_AI_SANDBOX_PREFIX } from './cli-agents.js';
import { readGrokTurn } from './grok-turns.js';

const HOME = os.homedir();
const GROK_HOME = process.env.GROK_HOME || path.join(HOME, '.grok');
const GROK_ACTIVE_SESSIONS = path.join(GROK_HOME, 'active_sessions.json');
export const GROK_SESSIONS_DIR = path.join(GROK_HOME, 'agent-host', 'sessions');
const CLAUDE_PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
const CODEX_SESSIONS_DIR = path.join(HOME, '.codex', 'sessions');

const pad = (n) => String(n).padStart(2, '0');

function fmtTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Parse `~/.grok/active_sessions.json` entries whose PIDs are currently alive. */
export function listGrokSessions({
  file = GROK_ACTIVE_SESSIONS,
  pidAliveFn = pidAlive,
  now = Date.now(),
} = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];

  const byId = new Map();
  for (const item of raw) {
    const sessionId = typeof item?.session_id === 'string' ? item.session_id.trim() : '';
    const pid = Number(item?.pid);
    if (!sessionId || !Number.isInteger(pid) || !pidAliveFn(pid)) continue;
    const startedAt = Date.parse(item.opened_at) || now;
    const prev = byId.get(sessionId);
    if (prev && prev.startedAt >= startedAt) continue;
    if (isInternalModuleAiCwd(item.cwd)) continue;
    byId.set(sessionId, {
      sessionId,
      kind: 'grok',
      pid,
      cwd: String(item.cwd || ''),
      startedAt,
      ageMin: Math.max(0, Math.round((now - startedAt) / 60_000)),
    });
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
}

/** Include the Terminal launcher itself and every process below it. */
export function findDescendantPids(rootPid, { runSync = spawnSync } = {}) {
  const pids = [rootPid];
  try {
    const res = runSync('ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 3000 });
    if (res.error || res.status !== 0) return pids;
    const children = new Map();
    for (const line of res.stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const pid = Number(m[1]), parent = Number(m[2]);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(pid);
    }
    const seen = new Set(pids);
    for (const parent of pids) {
      for (const pid of children.get(parent) ?? []) {
        if (seen.has(pid)) continue;
        pids.push(pid);
        seen.add(pid);
      }
    }
  } catch { /* The wrapper PID is still usable if ps is unavailable. */ }
  return pids;
}

function parseElapsedSeconds(etime) {
  // Format from `ps -o etime=`: [[dd-]hh:]mm:ss
  const m = String(etime || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return 0;
  const [, days = '0', hours = '0', mins = '0', secs = '0'] = m;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(mins)) * 60) + Number(secs);
}

/** Identify interactive claude/codex CLI processes from `ps` output, excluding daemons. */
export function parseCliProcesses(psOutput, now = Date.now()) {
  const out = [];
  for (const line of String(psOutput || '').split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const etime = m[2];
    const cmd = m[3].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;

    // Exclude background daemons, IDE helpers, and wrappers.
    if (/\bapp-server\b|Claude\.app|grok-agent-host|Code Helper|Cursor Helper/.test(cmd)) continue;
    const firstToken = cmd.split(/\s+/)[0] || '';
    const base = path.basename(firstToken);
    if (base !== 'claude' && base !== 'codex') continue;
    // Skip non-interactive single-shot print/exec invocations.
    if (base === 'claude' && /(?:^|\s)(?:-p|--print)(?:\s|$)/.test(cmd)) continue;
    if (base === 'codex' && /(?:^|\s)exec(?:\s|$)/.test(cmd)) continue;

    const elapsedMs = parseElapsedSeconds(etime) * 1000;
    const startedAt = now - elapsedMs;
    out.push({
      kind: base,
      pid,
      startedAt,
      ageMin: Math.max(0, Math.round(elapsedMs / 60_000)),
      command: cmd,
    });
  }
  return out;
}

function readProcessCwd(pid, runSync = spawnSync) {
  try {
    const res = runSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    if (res.status !== 0) return '';
    for (const line of String(res.stdout || '').split('\n')) {
      if (line.startsWith('n')) return line.slice(1).trim();
    }
  } catch {
    /* ignore */
  }
  return '';
}

function newestClaudeSessionForCwd(cwd, projectsDir = CLAUDE_PROJECTS_DIR) {
  if (!cwd) return null;
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const dir = path.join(projectsDir, slug);
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && !f.startsWith('agent-'))
      .map((f) => {
        const full = path.join(dir, f);
        return { id: f.slice(0, -6), file: full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files[0] ?? null;
  } catch {
    return null;
  }
}

function findLatestCodexRollouts(sessionsDir = CODEX_SESSIONS_DIR, maxFiles = 20) {
  const results = [];
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { results.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs }); } catch { /* ignore */ }
      }
    }
  };
  walk(sessionsDir);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

// A rollout's session_meta line can exceed 8 KiB (embedded instructions).
// Read the first complete line without loading a potentially large transcript.
function rolloutHead(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunks = [];
    for (;;) {
      const buf = Buffer.allocUnsafe(8192);
      const n = fs.readSync(fd, buf);
      chunks.push(buf.subarray(0, n));
      if (n < buf.length || chunks.at(-1).includes(10)) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { fs.closeSync(fd); }
}

function matchCodexSessionForCwd(cwd, sessionsDir = CODEX_SESSIONS_DIR, { sinceMs = 0 } = {}) {
  if (!cwd) return null;
  let match = null;
  for (const item of findLatestCodexRollouts(sessionsDir, sinceMs > 0 ? Infinity : 20)) {
    // Older unmodified rollouts cannot contain a newly started local session.
    if (sinceMs > 0 && item.mtimeMs < sinceMs) break;
    try {
      const head = rolloutHead(item.file);
      let sessionId = '';
      let matchedCwd = false;
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev?.type === 'session_meta') {
          if (sinceMs > 0) {
            const time = Date.parse(ev.timestamp) || Date.parse(ev.payload?.timestamp);
            if (!(time >= sinceMs) || String(ev.payload?.originator || '').toLowerCase().includes('exec')) continue;
          }
          sessionId = ev.payload?.session_id || ev.payload?.id || sessionId;
          if (ev.payload?.cwd === cwd) matchedCwd = true;
        } else if (!sinceMs && ev?.type === 'turn_context' && ev.payload?.cwd === cwd) {
          matchedCwd = true;
        }
      }
      if (matchedCwd && sessionId) {
        if (match) return null; // Multiple recent sessions in the same cwd: don't guess.
        match = { id: sessionId, file: item.file };
        if (!sinceMs) return match;
      }
    } catch {
      /* ignore */
    }
  }
  return match;
}

/** Discover interactive claude/codex CLI processes running on the local machine. */
export function listCliProcessSessions({
  runSync = spawnSync,
  claudeProjectsDir = CLAUDE_PROJECTS_DIR,
  codexSessionsDir = CODEX_SESSIONS_DIR,
  sinceMs = 0,
  now = Date.now(),
} = {}) {
  let psOut = '';
  try {
    const res = runSync('ps', ['-ax', '-o', 'pid=,etime=,command='], { encoding: 'utf8', timeout: 3000 });
    if (res.status === 0) psOut = res.stdout ?? '';
  } catch {
    return [];
  }

  const procs = parseCliProcesses(psOut, now);
  return procs.map((p) => {
    const cwd = readProcessCwd(p.pid, runSync);
    if (isInternalModuleAiCwd(cwd)) return null;
    const matched = p.kind === 'claude'
      ? newestClaudeSessionForCwd(cwd, claudeProjectsDir)
      : matchCodexSessionForCwd(cwd, codexSessionsDir, { sinceMs });
    return {
      sessionId: matched?.id || `${p.kind}-pid-${p.pid}`,
      kind: p.kind,
      pid: p.pid,
      cwd,
      startedAt: p.startedAt,
      ageMin: p.ageMin,
      ...(matched?.file ? { transcriptFile: matched.file } : {}),
      synthetic: !matched?.id,
    };
  }).filter(Boolean);
}

/** Discover ALL live local agent sessions (dsh + grok + interactive claude/codex). */
export function listAllSessions(opts = {}) {
  const {
    dshList = listDshSessions,
    grokList = listGrokSessions,
    cliList = listCliProcessSessions,
  } = opts;

  const dsh = (dshList() || []).map((s) => ({ ...s, kind: s.kind || 'dsh' }));
  const grok = grokList(opts) || [];
  const cli = cliList(opts) || [];

  const seen = new Set();
  const merged = [];
  for (const s of [...dsh, ...grok, ...cli]) {
    const key = `${s.kind}:${s.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(s);
  }
  return merged.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export function sessionLabel(s) {
  const kind = s.kind || 'dsh';
  const dir = (s.cwd || '(未知目录)').replace(HOME, '~');
  const id = String(s.sessionId || '').slice(0, 8);
  const age = s.ageMin != null
    ? (s.ageMin < 60 ? `${s.ageMin}m` : `${Math.floor(s.ageMin / 60)}h${s.ageMin % 60}m`)
    : '-';
  const title = [s.taskId && `#${s.taskId}`, s.name, s.paneId, s.offline ? 'offline' : s.status,
    (s.synthetic || (s.kind !== 'dsh' && !s.paneId)) && '只读'].filter(Boolean).join(' · ');
  return `[${kind}] ${id} · ${dir}${s.pid ? ` · pid ${s.pid}` : ''} · ${age}${title ? ` · ${title}` : ''}`;
}

/** Resolve a session reference by id prefix, cwd substring, or exact pid. */
export function resolveSession(ref, sessions = listAllSessions()) {
  if (!sessions.length) return { error: '当前没有正在运行的本地 agent 会话' };
  if (!ref) return { error: '需要指定会话', sessions };

  const q = String(ref).trim().toLowerCase();
  const byId = sessions.filter((s) => String(s.sessionId || '').toLowerCase().startsWith(q));
  if (byId.length === 1) return { session: byId[0] };
  if (byId.length > 1) return { error: `会话 id 前缀 "${ref}" 匹配到多个`, sessions: byId };

  if (/^\d+$/.test(q)) {
    const byPid = sessions.filter((s) => String(s.pid) === q);
    if (byPid.length === 1) return { session: byPid[0] };
    if (byPid.length > 1) return { error: `PID ${ref} 对应多个会话，请用 id 前缀区分`, sessions: byPid };
  }

  const byCwd = sessions.filter((s) => (s.cwd || '').toLowerCase().includes(q));
  if (byCwd.length === 1) return { session: byCwd[0] };
  if (byCwd.length > 1) return { error: `工作目录包含 "${ref}" 的会话有多个，请用 id 前缀区分`, sessions: byCwd };

  return { error: `找不到匹配 "${ref}" 的会话`, sessions };
}

/** Parse exporter sections, leaving ordinary reply headings and fenced examples intact. */
export function parseGrokMarkdown(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const turns = [];
  let role = null, start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = (role === 'assistant' || role === 'user') && line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      // Only a *paired* fence shields headings. An unfinished fence at the end
      // of a section must not hide the rest of the session export.
      for (let j = i + 1; j < lines.length; j++) {
        if (close.test(lines[j])) { i = j; break; }
      }
      continue;
    }
    const header = /^##\s+(User|Assistant|Tools)\s*$/.exec(line);
    if (!header || lines[i - 1]?.trim() || lines[i + 1]?.trim()) continue;
    if (header[1] === 'Tools') {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (!/^- [A-Za-z][\w .-]*:/.test(lines[j] ?? '')) continue;
    }
    if (role) turns.push({ role, text: lines.slice(start, i).join('\n').trim() });
    role = header[1].toLowerCase();
    start = i + 1;
  }
  if (role) turns.push({ role, text: lines.slice(start).join('\n').trim() });

  const lastUser = [...turns].reverse().find((t) => t.role === 'user' && t.text);
  const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant' && t.text);
  const assistantTurns = turns.filter((t) => t.role === 'assistant' && t.text).length;
  return {
    turns,
    userCount: turns.filter((t) => t.role === 'user').length,
    turnCount: assistantTurns,
    lastUserText: lastUser?.text ?? '',
    lastAssistantText: lastAssistant?.text ?? '',
    lastSectionRole: turns.at(-1)?.role ?? null,
  };
}

/** Parse Codex rollout JSONL lines into a session summary. */
export function parseCodexRollout(jsonl) {
  let lastUserText = '';
  let lastAssistantText = '';
  let working = false, currentProgress = '';
  let lastEventAt = null;
  let turnCount = 0;
  let eventCount = 0;
  const recentTools = [];

  for (const line of String(jsonl || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    eventCount++;
    const ts = Date.parse(ev.timestamp);
    if (Number.isFinite(ts)) lastEventAt = ts;

    if (ev.type === 'event_msg') {
      const p = ev.payload ?? {};
      if (p.type === 'user_message') {
        working = true;
        currentProgress = '';
        if (typeof p.message === 'string' && p.message.trim()) lastUserText = p.message.trim();
      } else if (['task_complete', 'turn_aborted', 'task_started'].includes(p.type)) {
        working = false;
        currentProgress = '';
      } else if (p.type === 'agent_message' && typeof p.message === 'string' && p.message.trim()) {
        lastAssistantText = p.message.trim();
        currentProgress = working && p.phase !== 'final_answer' ? lastAssistantText : '';
        turnCount++;
      }
    } else if (ev.type === 'response_item' && ev.payload?.type === 'function_call') {
      recentTools.push({
        name: ev.payload.name || '?',
        args: String(ev.payload.arguments || '').replace(/\s+/g, ' ').slice(0, 120),
        at: lastEventAt,
      });
      if (recentTools.length > 6) recentTools.shift();
    }
  }

  return {
    eventCount,
    turnCount,
    lastEventAt,
    lastEventLabel: lastEventAt ? fmtTime(lastEventAt) : '-',
    lastUserText,
    lastAssistantText,
    ...(currentProgress && { currentProgress }),
    recentTools,
    runningJob: null,
  };
}

function textFromContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text).join('\n').trim();
}

/** Parse Claude Code project JSONL transcript into a session summary. */
export function parseClaudeJsonl(jsonl) {
  let lastUserText = '';
  let lastAssistantText = '';
  let working = false, currentProgress = '';
  let lastEventAt = null;
  let turnCount = 0;
  let eventCount = 0;
  const recentTools = [];

  for (const line of String(jsonl || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.isSidechain === true || !ev) continue;
    eventCount++;
    const ts = Date.parse(ev.timestamp);
    if (Number.isFinite(ts)) lastEventAt = ts;

    const msg = ev.message;
    if (ev.type === 'user' && msg && !ev.isMeta) {
      const txt = textFromContent(msg.content);
      if (txt) {
        lastUserText = txt;
        working = true;
        currentProgress = '';
      }
    } else if (ev.type === 'assistant' && msg) {
      const txt = textFromContent(msg.content);
      if (msg.stop_reason === 'end_turn' || ev.isApiErrorMessage) {
        working = false;
        currentProgress = '';
      }
      if (txt) {
        lastAssistantText = txt;
        if (working) currentProgress = txt;
        turnCount++;
      }
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (b?.type === 'tool_use') {
            recentTools.push({
              name: b.name || '?',
              args: JSON.stringify(b.input ?? {}).slice(0, 120),
              at: lastEventAt,
            });
            if (recentTools.length > 6) recentTools.shift();
          }
        }
      }
    }
  }

  return {
    eventCount,
    turnCount,
    lastEventAt,
    lastEventLabel: lastEventAt ? fmtTime(lastEventAt) : '-',
    lastUserText,
    lastAssistantText,
    ...(currentProgress && { currentProgress }),
    recentTools,
    runningJob: null,
  };
}

function readTailText(file, maxBytes = 1024 * 1024) {
  const size = fs.statSync(file).size;
  if (size <= maxBytes) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    const text = buf.toString('utf8');
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function findTranscriptById(sessionId, kind, { claudeProjectsDir = CLAUDE_PROJECTS_DIR, codexSessionsDir = CODEX_SESSIONS_DIR } = {}) {
  if (kind === 'claude') {
    try {
      for (const dir of fs.readdirSync(claudeProjectsDir)) {
        const candidate = path.join(claudeProjectsDir, dir, `${sessionId}.jsonl`);
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch { /* ignore */ }
  }
  if (kind === 'codex') {
    for (const item of findLatestCodexRollouts(codexSessionsDir, Infinity)) {
      const name = path.basename(item.file);
      if (name === `${sessionId}.jsonl` || name.endsWith(`-${sessionId}.jsonl`)) return item.file;
    }
  }
  return null;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function validSessionId(id) {
  return typeof id === 'string' && id !== '.' && id !== '..' && /^[\w.-]+$/.test(id);
}

// Child model accounting can share its parent's turnNumber and finish earlier.
// It does not represent a completed turn of the interactive conversation.
const primaryGrokTurns = turns => turns.filter(t => t && !String(t.turnId || '').startsWith('usage:'));

export function readGrokSessionState(sessionId, { grokSessionsDir = GROK_SESSIONS_DIR } = {}) {
  if (!validSessionId(sessionId)) return null;
  const dir = path.join(grokSessionsDir, sessionId);
  const usage = readJson(path.join(dir, 'usage.json'));
  if (!usage) return null;
  const meta = readJson(path.join(dir, 'meta.json'));
  return {
    turns: Array.isArray(usage.turns) ? primaryGrokTurns(usage.turns) : [],
    usageUpdatedAtMs: Date.parse(usage.updatedAt) || 0,
    metaUpdatedAtMs: Number(meta?.updatedAtMs) || 0,
  };
}

export function detectSessionKind(sessionId, opts = {}) {
  if (!validSessionId(sessionId)) return null;
  try {
    if (fs.statSync(path.join(opts.grokSessionsDir ?? GROK_SESSIONS_DIR, sessionId)).isDirectory()) return 'grok';
  } catch { /* No Grok session directory. */ }
  for (const kind of ['claude', 'codex']) {
    if (findTranscriptById(sessionId, kind, opts)) return kind;
  }
  return null;
}

function exportGrok(sessionId, { runSync = spawnSync, grokBin = config.cliAgents.grok.bin }) {
  try {
    const res = runSync(grokBin, ['export', sessionId], {
      encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) return { error: (res.stderr || res.stdout || `grok export exit ${res.status}`).trim().slice(0, 300) };
    return parseGrokMarkdown(res.stdout);
  } catch (e) { return { error: `无法导出 grok 会话: ${e.message}` }; }
}

// Grok exports several assistant/tool sections per prompt. Only the final
// section before the next prompt can be the recorded turn's conclusion.
function grokReply(parsed, prompt) {
  let number = 0, reply = '';
  for (const section of parsed.turns) {
    if (section.role === 'user' && ++number > prompt) break;
    if (number === prompt) reply = section.role === 'assistant' ? section.text : '';
  }
  return reply;
}

function grokCurrentProgress(sessionId, parsed, { grokSessionsDir = GROK_SESSIONS_DIR }) {
  if (parsed.lastSectionRole !== 'assistant' || !parsed.userCount || !validSessionId(sessionId)) return '';
  let completed;
  try {
    const file = path.join(grokSessionsDir, sessionId, 'usage.json');
    const { turns } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(turns)) return '';
    const primary = primaryGrokTurns(turns);
    completed = Math.max(primary.length, Number(primary.at(-1)?.turnNumber) || 0);
  } catch (err) {
    // Grok creates usage.json at the end of the first turn. A partial
    // write or a read failure, on the other hand, tells us nothing.
    if (err.code !== 'ENOENT') return '';
    completed = 0;
  }
  return parsed.userCount === completed + 1 ? parsed.turns.at(-1).text : '';
}

function grokCompletion(sessionId, opts, sinceMs) {
  const state = readGrokSessionState(sessionId, opts);
  let turn, endedAtMs, prompt;
  for (const [index, t] of (state?.turns ?? []).entries()) {
    const time = Date.parse(t?.endedAt);
    if (time >= sinceMs && (!turn || (opts.first === true ? time < endedAtMs : time >= endedAtMs))) {
      turn = t;
      endedAtMs = time;
      prompt = Number(t.turnNumber) || index + 1;
    }
  }
  const empty = { turnEnd: null, reply: '' };
  if (!turn) return empty;
  const withinFlushWindow = (opts.now ?? Date.now()) - endedAtMs < 60_000;
  const pending = { ...empty, pending: true };
  const file = path.join(opts.grokSessionsDir ?? GROK_SESSIONS_DIR, sessionId, 'session.sqlite');
  let reply = readGrokTurn(file, turn.turnId);
  if (reply === null) {
    // Older Grok versions only export Markdown. A native turn ID is more
    // precise: internal turns need not produce a visible "## User" heading.
    if (withinFlushWindow && state.metaUpdatedAtMs && state.metaUpdatedAtMs < endedAtMs) return pending;
    const parsed = exportGrok(sessionId, opts);
    if (parsed.error) return withinFlushWindow ? pending : { ...empty, error: parsed.error };
    reply = grokReply(parsed, prompt);
  }
  if (withinFlushWindow && !reply) return pending;
  const kind = reply ? 'completed' : 'reply-unavailable';
  return { turnEnd: { time: endedAtMs, turn: turn.turnNumber, data: { reason: { kind } } }, reply };
}

function* transcriptEvents(text) {
  for (const line of text.split('\n')) {
    try { const ev = JSON.parse(line); if (ev) yield ev; } catch { /* Partial JSONL write. */ }
  }
}

// Catch-up may span a large tool transcript. Keep at most a chunk and one
// unfinished JSONL record in memory, even when the cursor is near the start.
function* completionEvents(file, size, bytes) {
  if (bytes <= 1024 * 1024) return yield* transcriptEvents(readTailText(file, bytes));
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    const decoder = new StringDecoder('utf8');
    let offset = Math.max(0, size - bytes), partial = '';
    while (offset < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - offset), offset);
      if (!n) break;
      offset += n;
      const text = partial + decoder.write(buf.subarray(0, n));
      const split = text.lastIndexOf('\n') + 1;
      yield* transcriptEvents(text.slice(0, split));
      partial = text.slice(split);
    }
    yield* transcriptEvents(partial + decoder.end());
  } finally { fs.closeSync(fd); }
}

function codexCompletion(events, select) {
  let lastMessage = '', turnEnd = null, reply = '';
  for (const ev of events) {
    if (ev.type !== 'event_msg') continue;
    const p = ev.payload ?? {};
    if (p.type === 'user_message' || p.type === 'task_started' || p.type === 'turn_aborted') lastMessage = '';
    if (p.type === 'agent_message' && p.message) lastMessage = p.message;
    if (p.type !== 'task_complete') continue;
    const time = Date.parse(ev.timestamp) || (p.completed_at != null ? Number(p.completed_at) * 1000 : NaN);
    if (select(time, turnEnd)) {
      turnEnd = { time, data: { reason: { kind: 'completed' } } };
      reply = String(p.last_agent_message || lastMessage || '').trim();
    }
    lastMessage = '';
  }
  return { turnEnd, reply };
}

function claudeCompletion(events, select) {
  let lastText = '', turnEnd = null, fallback = '', completedBlocks = null;
  const messages = new Map();
  for (const ev of events) {
    if (ev.isSidechain === true) continue;
    const msg = ev.message ?? {};
    if (ev.type === 'user' && !ev.isMeta && textFromContent(msg.content)) {
      // Tool results also have type "user", but do not start a new prompt.
      lastText = '';
      messages.clear();
    }
    if (ev.type !== 'assistant') continue;
    if (msg.id && !messages.has(msg.id)) messages.set(msg.id, []);
    const blocks = messages.get(msg.id);
    const part = textFromContent(msg.content);
    if (part) {
      blocks?.push(part);
      lastText = blocks ? blocks.join('\n') : part;
    }
    const time = Date.parse(ev.timestamp);
    if ((msg.stop_reason === 'end_turn' || ev.isApiErrorMessage === true) && select(time, turnEnd)) {
      turnEnd = { time, data: { reason: { kind: ev.isApiErrorMessage ? 'error' : 'completed' } } };
      completedBlocks = blocks;
      fallback = lastText;
    }
  }
  return { turnEnd, reply: completedBlocks?.join('\n') || fallback };
}

/** Latest recorded turn at or after sinceMs, or earliest for cursor replay with first:true. */
export function readSessionCompletion(sessionId, opts = {}) {
  const kind = opts.kind || detectSessionKind(sessionId, opts);
  const sinceMs = opts.sinceMs ?? 0;
  const first = opts.first === true;
  if (kind === 'dsh') return (opts.dshCompletionFn ?? readDshCompletion)(sessionId, {
    sinceMs, ...(first && { first }), ...(opts.transcriptFile && { file: opts.transcriptFile }),
  });
  if (kind === 'grok') return grokCompletion(sessionId, opts, sinceMs);
  const empty = { turnEnd: null, reply: '' };
  if (!['claude', 'codex'].includes(kind)) return empty;
  const file = opts.transcriptFile || findTranscriptById(sessionId, kind, opts);
  if (!file) return empty;
  try {
    const parse = kind === 'codex' ? codexCompletion : claudeCompletion;
    // A busy turn can push another completion outside the usual 1 MiB
    // window. Widen it until we see the preceding boundary or reach BOF.
    const size = fs.statSync(file).size;
    for (let bytes = 1024 * 1024; ; bytes *= 2) {
      let beforeCursor = false;
      const result = parse(completionEvents(file, size, bytes), (time, previous) => {
        if (time < sinceMs) beforeCursor = true;
        return time >= sinceMs && (!previous || (first ? time < previous.time : time >= previous.time));
      });
      if (!first || beforeCursor || bytes >= size) return { ...result, transcriptFile: file };
    }
  } catch (e) { return { ...empty, error: e.message }; }
}

/** Best-effort salvage on window exit; text by itself is not a completion signal. */
export function readSessionTranscript(sessionId, opts = {}) {
  const kind = opts.kind || detectSessionKind(sessionId, opts);
  if (!kind) return { reply: '' };
  const sum = summarizeSession({ sessionId, kind, cwd: opts.cwd || '', transcriptFile: opts.transcriptFile }, opts);
  return { reply: sum?.error ? '' : String(sum?.lastAssistantText || '').trim(), error: sum?.error };
}

/** Produce a unified summary of any local agent session (dsh / grok / claude / codex). */
export function summarizeSession(sessionOrId, opts = {}) {
  const {
    dshSummarize = summarizeDshSession,
    sessions = null,
  } = opts;

  let session = typeof sessionOrId === 'string'
    ? (sessions ?? listAllSessions()).find((s) => s.sessionId === sessionOrId) ?? { sessionId: sessionOrId, kind: 'dsh' }
    : sessionOrId;
  const kind = session?.kind || 'dsh';

  if (kind === 'dsh') {
    const res = dshSummarize(session.sessionId, { file: session.transcriptFile });
    return res.error ? res : { ...res, kind: 'dsh', sessionId: session.sessionId, cwd: session.cwd || '' };
  }

  if (kind === 'grok') {
    const parsed = exportGrok(session.sessionId, opts);
    if (parsed.error) return parsed;
    const currentProgress = grokCurrentProgress(session.sessionId, parsed, opts);
    return {
      kind: 'grok',
      sessionId: session.sessionId,
      cwd: session.cwd || '',
      eventCount: parsed.turns.length,
      turnCount: parsed.turnCount,
      lastEventAt: Date.now(),
      lastEventLabel: fmtTime(Date.now()),
      lastUserText: parsed.lastUserText,
      lastAssistantText: grokReply(parsed, parsed.userCount),
      ...(currentProgress && { currentProgress }),
      recentTools: [],
      runningJob: null,
    };
  }

  const file = session.transcriptFile || findTranscriptById(session.sessionId, kind, opts);
  if (!file) return { error: `找不到该 ${kind} 会话的转录文件` };
  let text;
  try {
    text = readTailText(file);
  } catch (err) {
    return { error: `读取 ${kind} 转录失败: ${err.message}` };
  }
  const parsed = kind === 'codex' ? parseCodexRollout(text) : parseClaudeJsonl(text);
  return { kind, sessionId: session.sessionId, cwd: session.cwd || '', file, ...parsed };
}

/** Digest used by watcher to detect new assistant replies on non-dsh sessions. */
export function replySignature(summary) {
  if (!summary || summary.error || !summary.lastAssistantText) return '';
  const hash = crypto.createHash('sha1').update(summary.lastAssistantText).digest('hex').slice(0, 12);
  return `${summary.turnCount ?? 0}:${hash}`;
}

/** Send a follow-up instruction to a live dsh / grok / claude / codex session. */
export async function sendToSession(
  session,
  instruction,
  { submit = true, runCliImpl = runCliAgent, injectDshImpl = injectDshPrompt } = {},
) {
  const kind = session?.kind || 'dsh';
  if (kind === 'dsh') {
    return injectDshImpl(session.sessionId, instruction, { submit });
  }
  if (!session.sessionId || session.synthetic || /^(?:claude|codex)-pid-\d+$/.test(session.sessionId)) {
    return { ok: false, error: `该 ${kind} 会话尚未生成可续接的 sessionId，无法远程下发指令` };
  }
  if (!['grok', 'claude', 'codex'].includes(kind)) {
    return { ok: false, error: `不支持向 ${kind} 会话发送指令` };
  }
  const res = await runCliImpl({
    backend: kind,
    prompt: instruction,
    cwd: session.cwd || config.workspace,
    sessionId: session.sessionId,
  });
  if (res.sessionId && res.sessionId !== session.sessionId) {
    return { ok: false, error: `${kind} 返回的会话 ID 与目标不符，已保留原绑定。请先核对执行结果，避免重复下发。` };
  }
  return {
    ok: true,
    mode: 'resume',
    kind,
    sessionId: session.sessionId,
    reply: res.text,
    usage: res.usage,
  };
}

const tmpDir = os.tmpdir();
let realTmpDir = tmpDir;
try { realTmpDir = fs.realpathSync(tmpDir); } catch { /* temporary directory may not exist yet */ }

function isInternalModuleAiCwd(cwd) {
  const dir = String(cwd);
  return dir.startsWith(path.join(tmpDir, MODULE_AI_SANDBOX_PREFIX))
    || dir.startsWith(path.join(realTmpDir, MODULE_AI_SANDBOX_PREFIX))
    || dir.includes('/' + MODULE_AI_SANDBOX_PREFIX);
}
