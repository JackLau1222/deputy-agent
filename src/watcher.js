import fs from 'node:fs';
import os from 'node:os';
import { store } from './store.js';
import { listSessions, readTailEvents, transcriptPath, sessionLabel } from './dsh.js';
import { log } from './log.js';

/**
 * Watches selected dsh sessions and pushes a Feishu message the moment one
 * finishes a turn.
 *
 * Nothing here is event-driven — dsh writes no "session finished" signal that
 * an outside process can subscribe to, so we diff the transcript instead:
 * poll cheaply (stat), and only when the file actually changed decompress its
 * tail and look for a `turn/end` record past the last sequence we saw.
 *
 * Cost per idle tick is one `stat()` per watched session; no model calls.
 */
const WATCH_KEY = 'watch:sessions';
const seqKey = (sessionId) => `watch:seq:${sessionId}`;
const msgKey = (sessionId) => `watch:lastmsg:${sessionId}`;
const cwdKey = (sessionId) => `watch:cwd:${sessionId}`;

/** Per-session { mtimeMs, size } so unchanged files skip decompression. */
const fileCache = new Map();

export function watchedSessions() {
  const list = store.getJson(WATCH_KEY, []);
  return Array.isArray(list) ? list : [];
}

function saveWatched(list) {
  store.setJson(WATCH_KEY, [...new Set(list)]);
}

/** Max seq already present, so a fresh watch does not replay history. */
function currentSeq(sessionId) {
  const { events } = readTailEvents(sessionId, { frames: 8, maxBytes: 512 * 1024 });
  if (!events?.length) return 0;
  return Math.max(...events.map((e) => Number(e.seq) || 0));
}

export function addWatch(session) {
  const list = watchedSessions();
  if (!list.includes(session.sessionId)) {
    list.push(session.sessionId);
    saveWatched(list);
  }
  store.setJson(seqKey(session.sessionId), currentSeq(session.sessionId));
  if (session.cwd) store.setJson(cwdKey(session.sessionId), session.cwd);
  fileCache.delete(session.sessionId);
}

export function removeWatch(sessionId) {
  saveWatched(watchedSessions().filter((id) => id !== sessionId));
  store.setJson(seqKey(sessionId), 0);
  fileCache.delete(sessionId);
}

function textOfMessage(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function shortTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtDuration(ms) {
  if (!ms || ms < 0) return '';
  const min = Math.round(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

/** Turn the events of one completed turn into a Feishu-friendly message. */
export function buildNotice(session, events, turnEnd) {
  const turn = turnEnd?.data?.turn;
  const inTurn = events.filter((e) => Number(e.seq) <= Number(turnEnd.seq));
  const sameTurn = turn != null ? inTurn.filter((e) => e.data?.turn === turn) : inTurn;

  const startEv = [...sameTurn].reverse().find((e) => e.type === 'turn/start');
  const duration = startEv ? turnEnd.time - startEv.time : 0;

  const toolCalls = sameTurn.filter((e) => e.type === 'tool/call');
  const toolNames = [...new Set(toolCalls.map((e) => e.data?.name).filter(Boolean))];

  const lastAssistant = [...sameTurn]
    .reverse()
    .filter((e) => e.type === 'assistant/message')
    .map((e) => textOfMessage(e.data?.message))
    .find((t) => t);

  const reason = turnEnd?.data?.reason?.kind ?? 'completed';
  const abormal = reason !== 'completed';

  const dir = (session.cwd || '').replace(os.homedir(), '~');
  const lines = [
    abormal ? `⚠️ ${dir} 这一轮提前结束（${reason}）` : `✅ ${dir} 跑完了`,
    `时间 ${shortTime(turnEnd.time)}${duration ? ` · 用时 ${fmtDuration(duration)}` : ''}${toolCalls.length ? ` · ${toolCalls.length} 次工具调用` : ''}`,
  ];
  if (toolNames.length) lines.push(`工具 ${toolNames.slice(0, 6).join(', ')}`);
  if (lastAssistant) {
    lines.push('', lastAssistant.length > 600 ? `${lastAssistant.slice(0, 600)}…` : lastAssistant);
  } else {
    lines.push('', '（这一轮没有可见的文字回复）');
  }
  return lines.join('\n');
}

async function tick(sessions, notify) {
  const wanted = new Set(watchedSessions());
  if (!wanted.size) return;

  // Iterate the *watched* set, not the live one: a session that exits between
  // two ticks drops out of servers.json, and its last turn/end would then
  // never be read. The transcript file outlives the process, so keep reading
  // it after the session is gone.
  const live = new Map(sessions.map((s) => [s.sessionId, s]));

  for (const sessionId of wanted) {
    const session = live.get(sessionId) ?? { sessionId, cwd: store.getJson(cwdKey(sessionId), '') };
    if (live.has(sessionId) && session.cwd) store.setJson(cwdKey(sessionId), session.cwd);

    const file = transcriptPath(session.sessionId);
    if (!file) continue;

    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }

    const prev = fileCache.get(session.sessionId);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue; // nothing new
    fileCache.set(session.sessionId, { mtimeMs: stat.mtimeMs, size: stat.size });

    const { events, error } = readTailEvents(session.sessionId, { frames: 48, maxBytes: 1024 * 1024 });
    if (error || !events?.length) continue;

    const lastSeq = Number(store.getJson(seqKey(session.sessionId), 0)) || 0;
    const fresh = events
      .filter((e) => (Number(e.seq) || 0) > lastSeq)
      .sort((a, b) => a.seq - b.seq);
    if (!fresh.length) continue;

    store.setJson(seqKey(session.sessionId), Math.max(...fresh.map((e) => Number(e.seq) || 0)));

    const endings = fresh.filter((e) => e.type === 'turn/end');
    for (const end of endings) {
      const notice = buildNotice(session, events, end);
      store.setJson(msgKey(session.sessionId), notice);
      log.info(`会话完成通知 → ${sessionLabel(session)}`);
      try {
        await notify(notice);
      } catch (err) {
        log.error('推送会话通知失败:', err?.message ?? err);
      }
    }
  }
}

export function startWatcher({ notify, intervalMs = 15_000 }) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await tick(listSessions(), notify);
    } catch (err) {
      log.warn('会话监听异常:', err?.message ?? err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return timer;
}

/** Restore the last notice for a session (used by /watch listing). */
export function lastNotice(sessionId) {
  return store.getJson(msgKey(sessionId), '');
}
