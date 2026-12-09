import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config } from './config.js';
import {
  listSessions as listDshSessions,
  summarizeSession as summarizeDshSession,
  injectPrompt as injectDshPrompt,
} from './dsh.js';
import { runCliAgent } from './cli-agents.js';

const HOME = os.homedir();
const GROK_HOME = process.env.GROK_HOME || path.join(HOME, '.grok');
const GROK_ACTIVE_SESSIONS = path.join(GROK_HOME, 'active_sessions.json');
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

function matchCodexSessionForCwd(cwd, sessionsDir = CODEX_SESSIONS_DIR) {
  if (!cwd) return null;
  for (const item of findLatestCodexRollouts(sessionsDir)) {
    try {
      const head = fs.readFileSync(item.file, 'utf8').slice(0, 8192);
      let sessionId = '';
      let matchedCwd = false;
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev?.type === 'session_meta') {
          sessionId = ev.payload?.session_id || ev.payload?.id || sessionId;
          if (ev.payload?.cwd === cwd) matchedCwd = true;
        } else if (ev?.type === 'turn_context' && ev.payload?.cwd === cwd) {
          matchedCwd = true;
        }
      }
      if (matchedCwd && sessionId) return { id: sessionId, file: item.file };
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Discover interactive claude/codex CLI processes running on the local machine. */
export function listCliProcessSessions({
  runSync = spawnSync,
  claudeProjectsDir = CLAUDE_PROJECTS_DIR,
  codexSessionsDir = CODEX_SESSIONS_DIR,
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
    const matched = p.kind === 'claude'
      ? newestClaudeSessionForCwd(cwd, claudeProjectsDir)
      : matchCodexSessionForCwd(cwd, codexSessionsDir);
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
  });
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
  return `[${kind}] ${id} · ${dir}${s.pid ? ` · pid ${s.pid}` : ''} · ${age}`;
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

/** Parse `grok export <sessionId>` Markdown into structured user/assistant turns. */
export function parseGrokMarkdown(markdown) {
  const turns = [];
  let current = null;
  for (const line of String(markdown || '').split('\n')) {
    if (/^##\s+User\s*$/.test(line)) {
      if (current) turns.push({ role: current.role, text: current.lines.join('\n').trim() });
      current = { role: 'user', lines: [] };
    } else if (/^##\s+Assistant\s*$/.test(line)) {
      if (current) turns.push({ role: current.role, text: current.lines.join('\n').trim() });
      current = { role: 'assistant', lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) turns.push({ role: current.role, text: current.lines.join('\n').trim() });

  const lastUser = [...turns].reverse().find((t) => t.role === 'user' && t.text);
  const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant' && t.text);
  const assistantTurns = turns.filter((t) => t.role === 'assistant' && t.text).length;
  return {
    turns,
    turnCount: assistantTurns,
    lastUserText: lastUser?.text ?? '',
    lastAssistantText: lastAssistant?.text ?? '',
  };
}

/** Parse Codex rollout JSONL lines into a session summary. */
export function parseCodexRollout(jsonl) {
  let lastUserText = '';
  let lastAssistantText = '';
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
      if (p.type === 'user_message' && typeof p.message === 'string' && p.message.trim()) {
        lastUserText = p.message.trim();
      } else if (p.type === 'agent_message' && typeof p.message === 'string' && p.message.trim()) {
        lastAssistantText = p.message.trim();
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
    recentTools,
    runningJob: null,
  };
}

/** Parse Claude Code project JSONL transcript into a session summary. */
export function parseClaudeJsonl(jsonl) {
  let lastUserText = '';
  let lastAssistantText = '';
  let lastEventAt = null;
  let turnCount = 0;
  let eventCount = 0;
  const recentTools = [];

  const textFromContent = (content) => {
    if (typeof content === 'string') return content.trim();
    if (!Array.isArray(content)) return '';
    return content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
  };

  for (const line of String(jsonl || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    eventCount++;
    const ts = Date.parse(ev.timestamp);
    if (Number.isFinite(ts)) lastEventAt = ts;

    const msg = ev.message;
    if (ev.type === 'user' && msg) {
      const txt = textFromContent(msg.content);
      if (txt) lastUserText = txt;
    } else if (ev.type === 'assistant' && msg) {
      const txt = textFromContent(msg.content);
      if (txt) {
        lastAssistantText = txt;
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
    for (const item of findLatestCodexRollouts(codexSessionsDir, 50)) {
      if (item.file.includes(sessionId)) return item.file;
    }
  }
  return null;
}

/** Produce a unified summary of any local agent session (dsh / grok / claude / codex). */
export function summarizeSession(sessionOrId, opts = {}) {
  const {
    dshSummarize = summarizeDshSession,
    runSync = spawnSync,
    grokBin = config.cliAgents.grok.bin,
    sessions = null,
  } = opts;

  let session = typeof sessionOrId === 'string'
    ? (sessions ?? listAllSessions()).find((s) => s.sessionId === sessionOrId) ?? { sessionId: sessionOrId, kind: 'dsh' }
    : sessionOrId;
  const kind = session?.kind || 'dsh';

  if (kind === 'dsh') {
    const res = dshSummarize(session.sessionId);
    return res.error ? res : { ...res, kind: 'dsh', sessionId: session.sessionId, cwd: session.cwd || '' };
  }

  if (kind === 'grok') {
    const res = runSync(grokBin, ['export', session.sessionId], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (res.error) return { error: `无法导出 grok 会话: ${res.error.message}` };
    if (res.status !== 0) {
      return { error: (res.stderr || res.stdout || `grok export exit ${res.status}`).trim().slice(0, 300) };
    }
    const parsed = parseGrokMarkdown(res.stdout);
    return {
      kind: 'grok',
      sessionId: session.sessionId,
      cwd: session.cwd || '',
      eventCount: parsed.turns.length,
      turnCount: parsed.turnCount,
      lastEventAt: Date.now(),
      lastEventLabel: fmtTime(Date.now()),
      lastUserText: parsed.lastUserText,
      lastAssistantText: parsed.lastAssistantText,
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
  if (session.synthetic || /^(?:claude|codex)-pid-\d+$/.test(String(session.sessionId || ''))) {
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
  return {
    ok: true,
    mode: 'resume',
    kind,
    sessionId: res.sessionId || session.sessionId,
    reply: res.text,
    usage: res.usage,
  };
}
