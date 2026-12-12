import fs from 'node:fs';
import os from 'node:os';
import { store as defaultStore } from './store.js';
import { readTailEvents, transcriptPath } from './dsh.js';
import { listAllSessions, summarizeSession, replySignature, sessionLabel } from './sessions.js';
import { bindMessageSession } from './reply-routing.js';
import { log } from './log.js';

/**
 * Watches selected local agent sessions (dsh / grok / claude / codex) and
 * pushes a Feishu message when a turn finishes.
 *
 * - dsh: cheap stat() on the zstd transcript, then decompress tail for `turn/end`.
 * - grok / claude / codex: summarize only explicitly watched sessions and wait
 *   for one stable tick (two matching signatures) before pushing so streaming
 *   partial output is not sent prematurely.
 */
const WATCH_KEY = 'watch:sessions';
const seqKey = (sessionId) => `watch:seq:${sessionId}`;
const sigKey = (sessionId) => `watch:sig:${sessionId}`;
const msgKey = (sessionId) => `watch:lastmsg:${sessionId}`;
const cwdKey = (sessionId) => `watch:cwd:${sessionId}`;
const kindKey = (sessionId) => `watch:kind:${sessionId}`;

/** Per-session { mtimeMs, size } so unchanged dsh files skip decompression. */
const fileCache = new Map();
/** Per-session pending signature for non-dsh stability debounce. */
const pendingSigs = new Map();

export function watchedSessions(store = defaultStore) {
  const list = store.getJson(WATCH_KEY, []);
  return Array.isArray(list) ? list : [];
}

function saveWatched(list, store = defaultStore) {
  store.setJson(WATCH_KEY, [...new Set(list)]);
}

/** Max seq already present for a dsh session, so a fresh watch does not replay history. */
function currentSeq(sessionId) {
  const { events } = readTailEvents(sessionId, { frames: 8, maxBytes: 512 * 1024 });
  if (!events?.length) return 0;
  return Math.max(...events.map((e) => Number(e.seq) || 0));
}

export function addWatch(session, { store = defaultStore, summarizeFn = summarizeSession } = {}) {
  const list = watchedSessions(store);
  if (!list.includes(session.sessionId)) {
    list.push(session.sessionId);
    saveWatched(list, store);
  }
  const kind = session.kind || 'dsh';
  store.setJson(kindKey(session.sessionId), kind);
  if (session.cwd) store.setJson(cwdKey(session.sessionId), session.cwd);
  if (kind === 'dsh') {
    store.setJson(seqKey(session.sessionId), currentSeq(session.sessionId));
    fileCache.delete(session.sessionId);
  } else {
    const sum = summarizeFn(session);
    store.setJson(sigKey(session.sessionId), replySignature(sum));
    pendingSigs.delete(session.sessionId);
  }
}

export function removeWatch(sessionId, { store = defaultStore } = {}) {
  saveWatched(watchedSessions(store).filter((id) => id !== sessionId), store);
  store.setJson(seqKey(sessionId), 0);
  store.setJson(sigKey(sessionId), '');
  fileCache.delete(sessionId);
  pendingSigs.delete(sessionId);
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

/** Turn the events of one completed dsh turn into a Feishu-friendly message. */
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

/** Turn a new assistant reply from a grok/claude/codex session into a Feishu notice. */
export function buildGenericNotice(session, summary, { now = Date.now() } = {}) {
  const dir = (session.cwd || summary?.cwd || '(未知目录)').replace(os.homedir(), '~');
  const kind = session.kind || summary?.kind || 'agent';
  const reply = String(summary?.lastAssistantText || '').trim();
  const lines = [
    `✅ [${kind}] ${dir} 跑完了`,
    `会话 ${String(session.sessionId || '').slice(0, 8)} · 时间 ${shortTime(summary?.lastEventAt || now)}`,
  ];
  if (summary?.recentTools?.length) {
    const names = [...new Set(summary.recentTools.map((t) => t.name).filter(Boolean))];
    if (names.length) lines.push(`工具 ${names.slice(0, 6).join(', ')}`);
  }
  lines.push('', reply ? (reply.length > 600 ? `${reply.slice(0, 600)}…` : reply) : '（这一轮没有可见的文字回复）');
  return lines.join('\n');
}

export async function watchSessionsOnce(
  sessions,
  notify,
  { store = defaultStore, summarizeFn = summarizeSession, now = Date.now(), pending = pendingSigs } = {},
) {
  const wanted = new Set(watchedSessions(store));
  if (!wanted.size) return;

  const live = new Map(sessions.map((s) => [s.sessionId, s]));

  for (const sessionId of wanted) {
    const storedKind = store.getJson(kindKey(sessionId), 'dsh') || 'dsh';
    const session = live.get(sessionId) ?? {
      sessionId,
      kind: storedKind,
      cwd: store.getJson(cwdKey(sessionId), ''),
    };
    const kind = session.kind || storedKind;
    if (live.has(sessionId) && session.cwd) store.setJson(cwdKey(sessionId), session.cwd);
    if (live.has(sessionId) && session.kind) store.setJson(kindKey(sessionId), session.kind);

    if (kind !== 'dsh') {
      const sum = summarizeFn(session);
      if (sum?.error) continue;
      const sig = replySignature(sum);
      const lastSig = store.getJson(sigKey(sessionId), '') || '';
      if (!sig || sig === lastSig) {
        pending.delete(sessionId);
        continue;
      }
      // Wait one extra tick with the exact same digest so streaming partial output settles.
      if (pending.get(sessionId) !== sig) {
        pending.set(sessionId, sig);
        continue;
      }
      pending.delete(sessionId);
      store.setJson(sigKey(sessionId), sig);
      const notice = buildGenericNotice(session, sum, { now });
      store.setJson(msgKey(sessionId), notice);
      log.info(`会话完成通知 → ${sessionLabel(session)}`);
      try {
        const sentIds = await notify(notice);
        bindMessageSession(store, sentIds, { sessionId: session.sessionId, kind, cwd: session.cwd });
      } catch (err) {
        log.error('推送会话通知失败:', err?.message ?? err);
      }
      continue;
    }

    const file = transcriptPath(session.sessionId);
    if (!file) continue;

    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }

    const prev = fileCache.get(session.sessionId);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) continue;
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
        const sentIds = await notify(notice);
        bindMessageSession(store, sentIds, { sessionId: session.sessionId, kind: 'dsh', cwd: session.cwd });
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
      await watchSessionsOnce(listAllSessions(), notify);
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
export function lastNotice(sessionId, store = defaultStore) {
  return store.getJson(msgKey(sessionId), '');
}
