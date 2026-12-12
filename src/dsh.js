import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { log } from './log.js';

/**
 * Bridge to *running* dsh-TUI sessions.
 *
 * Three primitives, all backed by files dsh already maintains:
 *
 *  - discovery : `~/.dsh-tui/inject/servers.json` lists every live session
 *                (pid, sessionId, cwd, socketPath)
 *  - read      : `~/.dsh/sessions/<cwd-slug>/<sessionId>/session.v4.jsonl.zstd`
 *                is a sequence of *concatenated* zstd frames (one per flush),
 *                so the tail is read by decompressing the last few frames —
 *                `zstdDecompressSync` alone only yields the first frame.
 *  - write     : a per-session Unix socket at `~/.dsh-tui/inject/<id>.sock`
 *                speaking newline-delimited JSON:
 *                `{type:"prompt.append",text}` and
 *                `{type:"command.execute",command:"prompt.submit"}`
 */
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const SESSIONS_DIR = path.join(DSH_HOME, 'sessions');
const INJECT_DIR = path.join(os.homedir(), '.dsh-tui', 'inject');
const SERVERS_FILE = path.join(INJECT_DIR, 'servers.json');

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** Cap how much of a transcript we pull into memory. */
const MAX_READ_BYTES = 32 * 1024 * 1024;

const pad = (n) => String(n).padStart(2, '0');

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Live dsh-TUI sessions, newest first. */
export function listSessions() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(SERVERS_FILE, 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];

  return raw
    .filter((s) => s && typeof s.pid === 'number' && typeof s.sessionId === 'string')
    .filter((s) => pidAlive(s.pid))
    .map((s) => ({
      sessionId: s.sessionId,
      pid: s.pid,
      cwd: s.cwd,
      startedAt: s.startedAt,
      socketPath: s.socketPath,
      ageMin: Math.round((Date.now() - s.startedAt) / 60_000),
    }))
    .sort((a, b) => b.startedAt - a.startedAt);
}

/** Resolve a user-supplied reference (id prefix, cwd fragment) to one session. */
export function resolveSession(ref, sessions = listSessions()) {
  if (!sessions.length) return { error: '当前没有正在运行的 dsh 会话' };
  if (!ref) return { error: '需要指定会话', sessions };

  const q = String(ref).trim().toLowerCase();
  const byId = sessions.filter((s) => s.sessionId.toLowerCase().startsWith(q));
  if (byId.length === 1) return { session: byId[0] };
  if (byId.length > 1) return { error: `会话 id 前缀 "${ref}" 匹配到多个`, sessions: byId };

  const byCwd = sessions.filter((s) => (s.cwd || '').toLowerCase().includes(q));
  if (byCwd.length === 1) return { session: byCwd[0] };
  if (byCwd.length > 1) return { error: `工作目录包含 "${ref}" 的会话有多个，请用 id 前缀区分`, sessions: byCwd };

  return { error: `找不到匹配 "${ref}" 的会话`, sessions };
}

export function transcriptPath(sessionId) {
  let dirs;
  try {
    dirs = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = path.join(SESSIONS_DIR, d, sessionId, 'session.v4.jsonl.zstd');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Decompress the last `frames` zstd frames of a transcript and return the
 * parsed events, oldest first. Frames are independent, so this avoids
 * decompressing megabytes of history just to see the latest activity.
 */
export function readTailEvents(sessionId, opts = {}) {
  const file = opts.file ?? transcriptPath(sessionId);
  if (!file) return { error: '找不到该会话的转录文件' };
  return readTailFromFile(file, opts);
}

/** Same as {@link readTailEvents} but takes an explicit transcript path. */
export function readTailFromFile(file, { frames = 16, maxBytes = MAX_READ_BYTES, replaySince } = {}) {

  let buf;
  try {
    const size = fs.statSync(file).size;
    if (size <= maxBytes) {
      buf = fs.readFileSync(file);
    } else {
      // Huge history: read only the tail slice and start from the first frame
      // boundary inside it — enough to see recent activity, far cheaper.
      const fd = fs.openSync(file, 'r');
      buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      fs.closeSync(fd);
    }
  } catch (err) {
    return { error: `读取转录失败: ${err.message}` };
  }

  // Frame boundaries = every zstd magic occurrence.
  const offsets = [];
  for (let i = 0; (i = buf.indexOf(ZSTD_MAGIC, i)) !== -1; i += 4) offsets.push(i);
  if (!offsets.length) return { error: '转录文件不含合法 zstd 帧' };

  // In replay mode the cursor, not the normal frame budget, determines
  // how far back to look. Read backwards and restore transcript order.
  const from = replaySince == null ? Math.max(0, offsets.length - frames) : 0;
  const events = [];
  for (let k = offsets.length - 1; k >= from; k--) {
    const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
    try {
      const text = zlib.zstdDecompressSync(buf.subarray(offsets[k], end)).toString('utf8');
      for (const line of text.split('\n').reverse()) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (replaySince != null && ev.type === 'turn/end' && Number(ev.time) < replaySince) {
            return { file, events: events.reverse() };
          }
          events.push(ev);
        } catch {
          /* skip malformed line */
        }
      }
    } catch {
      /* a frame we cannot decode (or a false-positive magic) — skip */
    }
  }
  return { file, events: events.reverse() };
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** Condense a session's recent activity into something worth reading on a phone. */
export function summarizeSession(sessionId, { frames = 24, file: transcript } = {}) {
  const { events, file, error } = readTailEvents(sessionId, { frames, file: transcript });
  if (error) return { error };

  const out = {
    file,
    eventCount: events.length,
    lastEventAt: null,
    lastUserText: '',
    lastAssistantText: '',
    recentTools: [],
    runningJob: null,
  };

  let working = false, turn;
  for (const ev of events) {
    const t = Number(ev?.time) || null;
    if (t) out.lastEventAt = t;

    if (ev.type === 'user/message' || ev.type === 'turn/start' || ev.type === 'turn/end') {
      working = ev.type !== 'turn/end';
      turn = ev.data?.turn;
      delete out.currentProgress;
    }
    if (ev.type === 'user/message') {
      const txt = textOfContent(ev.data?.message?.content ?? ev.data?.content);
      if (txt) out.lastUserText = txt;
    } else if (ev.type === 'assistant/message') {
      const txt = textOfContent(ev.data?.message?.content);
      if (txt) out.lastAssistantText = txt;
      if (txt && working && (turn == null || ev.data?.turn === turn)) out.currentProgress = txt;
    } else if (ev.type === 'tool/call') {
      out.recentTools.push({
        name: ev.data?.name ?? '?',
        args: String(ev.data?.arguments ?? '').replace(/\s+/g, ' ').slice(0, 120),
        at: t,
      });
      if (out.recentTools.length > 6) out.recentTools.shift();
    } else if (ev.type === 'job/registered') {
      out.runningJob = {
        id: ev.data?.jobId,
        kind: ev.data?.kind,
        label: String(ev.data?.label ?? '').slice(0, 120),
      };
    } else if (ev.type === 'job/settled') {
      if (out.runningJob && out.runningJob.id === ev.data?.jobId) out.runningJob = null;
    }
  }

  out.lastEventLabel = out.lastEventAt ? fmtTime(out.lastEventAt) : '-';
  return out;
}

/**
 * Find the turn that ended at or after `sinceMs`, with whatever the assistant
 * said in that turn.
 *
 * This is what a background-task supervisor needs: a task is "finished" once
 * the transcript holds a `turn/end` newer than the moment we handed it over,
 * and the sentence worth sending the user is the last assistant text of that
 * same turn.
 *
 * @returns {{turnEnd: object|null, reply: string, events: object[]}}
 */
export function readCompletion(sessionId, {
  sinceMs = 0, first = false, file, frames = 64, maxBytes = first === true ? MAX_READ_BYTES : 4 * 1024 * 1024,
} = {}) {
  const { events, error } = readTailEvents(sessionId, { frames, maxBytes, file, replaySince: first === true ? sinceMs : null });
  if (error) return { error, turnEnd: null, reply: '', events: [] };

  const ordered = [...events].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  let turnEnd = null;
  for (const ev of ordered) {
    if (ev.type !== 'turn/end' || !(Number(ev.time) >= sinceMs)) continue;
    if (!turnEnd || first !== true || Number(ev.time) < Number(turnEnd.time)) turnEnd = ev;
  }
  if (!turnEnd) return { turnEnd: null, reply: '', events: ordered };

  const turn = turnEnd.data?.turn;
  let reply = '';
  for (let i = ordered.indexOf(turnEnd) - 1; i >= 0; i--) {
    const ev = ordered[i];
    if (turn == null && ev.type === 'turn/end') break;
    if (ev.type !== 'assistant/message' || (turn != null && ev.data?.turn !== turn)) continue;
    reply = textOfContent(ev.data?.message?.content);
    if (reply) break;
  }
  return { turnEnd, reply, events: ordered };
}

/** Locate a live session by the pid that owns it (herdr pane → servers.json). */
export function findSessionByPid(pid, sessions = listSessions()) {
  const want = Number(pid);
  return sessions.find((s) => s.pid === want) ?? null;
}

/**
 * Push text into a live session's prompt box and optionally submit it.
 * The trailing space is dsh's convention for "append without submitting";
 * `prompt.submit` then sends the turn.
 */export function injectPrompt(sessionId, text, { submit = true, timeoutMs = 4000 } = {}) {
  const sockPath = path.join(INJECT_DIR, `${sessionId}.sock`);
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const sock = net.createConnection(sockPath);
    sock.setTimeout(timeoutMs);

    sock.on('connect', () => {
      const payload =
        `${JSON.stringify({ type: 'prompt.append', text: `${text} ` })}\n` +
        (submit ? `${JSON.stringify({ type: 'command.execute', command: 'prompt.submit' })}\n` : '');
      sock.write(payload, () => {
        sock.end();
        done({ ok: true, submitted: submit, socket: sockPath });
      });
    });

    sock.on('timeout', () => {
      sock.destroy();
      done({ ok: false, error: '连接注入通道超时（会话可能已退出）' });
    });

    sock.on('error', (err) => {
      log.warn('注入通道错误:', err.message);
      done({ ok: false, error: `连接注入通道失败: ${err.message}` });
    });
  });
}

/** One-line label for a session, used in listings. */
export function sessionLabel(s) {
  const short = s.sessionId.slice(0, 8);
  const dir = (s.cwd || '').replace(os.homedir(), '~');
  return `${short}  ${dir}  (pid ${s.pid}, ${s.ageMin} 分钟)`;
}
