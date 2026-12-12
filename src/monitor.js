import { watchOnce } from './taskwatch.js';
import { buildNotice, watchedSessions } from './watcher.js';
import { formatSessionBadge } from './reply-routing.js';
import { log } from './log.js';

const subscriptions = 'control:subscriptions';
const cursor = (chat, id) => `control:cursor:${chat}:${id}`;
const pendingKey = id => `control:pending:${id}`;
const historyKey = id => `control:history:${id}`;
const progressInterval = 120_000;
const stallAfter = 30 * 60_000;

/** A subscription survives both the task's first completion and a service restart.
 * Tasks deliver their own first result; subsequent turns share the same cursor. */
export function createMonitor({ store, tasks, now, notify, read, summarize, schedules }) {
  const subscriptionsFor = () => store.getJson(subscriptions, []);
  function edit(chatId, change) {
    const rows = subscriptionsFor();
    let row = rows.find(r => r.chatId === chatId);
    if (!row) rows.push(row = { chatId, targets: [], exclude: [] });
    change(row);
    store.setJson(subscriptions, rows);
  }
  const getRow = chat => subscriptionsFor().find(r => r.chatId === chat);
  const watched = (chat, id) => {
    const row = getRow(chat);
    return !!row && (row.targets.some(t => t.sessionId === id) || (row.allSince != null && !row.exclude.includes(id)));
  };
  const pending = id => store.getJson(pendingKey(id));
  const outstanding = id => pending(id) || store.getJson(`control:queue:${id}`, []).length;
  const history = id => store.getJson(historyKey(id), []);
  function release(id, started) {
    if (pending(id)?.since === started) store.setJson(pendingKey(id), null);
  }

  function watch(msg, session, since = now()) {
    if (!session?.sessionId || session.synthetic) return;
    const { sessionId, kind, name, taskId, cwd, paneId, transcriptFile } = session;
    const key = cursor(msg.chatId, sessionId);
    const existing = getRow(msg.chatId);
    if (!existing?.targets.some(t => t.sessionId === sessionId)) {
      const baseline = existing?.allSince != null && !existing.exclude.includes(sessionId)
        ? Math.min(since, existing.allSince) : since;
      const previous = store.getJson(key, {});
      store.setJson(key, { ...previous, since: Math.max(previous.since || 0, baseline),
        seq: session.completionSeq || 0, terminalId: session.terminalId });
    }
    edit(msg.chatId, row => {
      row.exclude = row.exclude.filter(id => id !== sessionId);
      row.targets = row.targets.filter(t => t.sessionId !== sessionId);
      row.targets.push({ sessionId, kind, name, taskId, cwd, paneId, transcriptFile });
    });
  }
  function begin(msg, session, since, scheduled, queued) {
    if (!queued || !watched(msg.chatId, session.sessionId)) watch(msg, session, since);
    store.setJson(pendingKey(session.sessionId), { since, chatId: msg.chatId, scheduled,
      seq: session.completionSeq || 0, terminalId: session.terminalId });
  }
  function register(res, msg) {
    if (!res?.ok || !res.taskId) return;
    const { agent: kind, startedAt, terminalId, sessionId, taskId } = res;
    store.setJson(`task:meta:${taskId}`, { ...tasks.getMeta(taskId), kind, startedAt, terminalId });
    if (sessionId) watch(msg, { ...res, kind }, startedAt || tasks.get(taskId).created_at);
  }
  function all(msg, enabled) {
    edit(msg.chatId, row => {
      row.allSince = enabled ? now() : null;
      row.exclude = [];
      if (!enabled) row.targets = row.targets.filter(t => outstanding(t.sessionId)).map(t => ({ ...t, finishOnly: true }));
    });
  }
  function remove(msg, ref) {
    let found = false;
    edit(msg.chatId, row => {
      const matches = row.targets.filter(t => t.sessionId.startsWith(ref) || t.name === ref);
      if (matches.length > 1) return;
      const id = matches[0]?.sessionId || ref;
      found = !!matches.length || row.allSince != null;
      if (row.allSince != null && !row.exclude.includes(id)) row.exclude.push(id);
      row.targets = row.targets.filter(t => t.sessionId !== id || outstanding(id));
      const remaining = row.targets.find(t => t.sessionId === id);
      if (remaining) remaining.finishOnly = true;
    });
    return found;
  }
  function describe(chat) {
    const row = getRow(chat);
    return [row?.allSince != null ? `全部会话（排除 ${row.exclude.length} 个）` : '当前订阅：',
      ...(row?.targets || []).map(t => `${t.name || ''} ${formatSessionBadge(t)}`),
      '/watch <会话|all> · /unwatch <会话|all>'].join('\n');
  }
  function migrate(chatId) {
    if (!chatId || store.getJson('control:migrated')) return;
    for (const sessionId of watchedSessions(store)) {
      if (watched(chatId, sessionId)) continue;
      watch({ chatId }, { sessionId, kind: store.getJson(`watch:kind:${sessionId}`, 'dsh'),
        cwd: store.getJson(`watch:cwd:${sessionId}`, '') });
      // An old machine's closed TUI is not a new outage on first startup.
      const key = cursor(chatId, sessionId);
      store.setJson(key, { ...store.getJson(key), migrated: true });
    }
    store.setJson('control:migrated', true);
  }

  function record(target, time, reply, failed, launchTaskId) {
    const id = target.sessionId;
    const entries = history(id);
    const old = entries.find(e => e.time === time);
    if (old) return old.silent;
    const inFlight = pending(id);
    if (inFlight && time >= inFlight.since) release(id, inFlight.since);
    const { silent } = schedules.complete(id, { reply, failed, time, launchTaskId,
      scheduledSince: inFlight?.scheduled ? inFlight.since : null });
    store.setJson(historyKey(id), [{ time, reply: reply.slice(0, 1200), failed, silent }, ...entries.slice(0, 9)]);
    return silent;
  }

  async function taskNotice(chat, text, task) {
    schedules.linkTask(task);
    const target = { sessionId: task.session_id, kind: task._kind, name: task.name, taskId: task.id, cwd: task.cwd };
    if (!task.session_id) return notify(chat, text, target);
    if (!getRow(chat)?.targets.some(t => t.sessionId === task.session_id)) {
      watch({ chatId: chat }, { ...target, paneId: task.pane_id }, task._startedAt || task.created_at);
    }
    const time = task.endedAt || task.updated_at || now();
    const failed = task.status !== 'done' || task.reason !== 'completed';
    const silent = record(target, time, task.result || '', failed, task.id);
    const key = cursor(chat, task.session_id);
    const state = store.getJson(key, {});
    if (state.deliveredTask === task.id) return [];
    const ids = silent ? [] : await notify(chat, text, target);
    store.setJson(key, { ...state, since: Math.max(state.since || 0, time + 1), deliveredTask: task.id, status: 'done' });
    return ids;
  }

  async function observe(chat, target, live, error, first, active) {
    const { sessionId: id } = target;
    const key = cursor(chat, id);
    const state = store.getJson(key, { since: first });
    const s = live ? { ...target, ...live } : target;
    const title = `${s.name || ''} ${formatSessionBadge(s)}`.trim();
    const post = text => notify(chat, `${text}\n↳ ${title} · 回复本消息继续`, s);
    const time = now();
    // The transcript can rotate or receive another turn during a Feishu outage.
    // Keep the original delivery and cursor together until the send succeeds.
    async function flush() {
      await post(state.outbox);
      delete state.outbox;
      store.setJson(key, state);
    }
    if (state.outbox) return flush();
    const flight = pending(id);
    if (!active && live && !['grok', 'claude', 'codex', 'dsh'].includes(live.kind)) {
      // No native transcript adapter. Never scrape raw terminal text into Feishu.
      const baseline = flight || state;
      if (baseline.terminalId === live.terminalId && live.completionSeq > baseline.seq &&
          ['done', 'idle'].includes(live.status)) {
        record(s, time, '', false);
        state.seq = live.completionSeq;
        state.status = live.status;
        state.outbox = '✅ Herdr 报告本轮已结束，该 CLI 暂无转录支持，请在原窗口查看正文。';
        store.setJson(key, state);
        return flush();
      }
    }
    if (!active) {
      const result = await read(id, { ...s, sinceMs: state.since, now: time, first: true });
      if (result?.turnEnd?.time >= state.since) {
        const { turnEnd, reply = '', events } = result;
        const reason = turnEnd.data?.reason?.kind || 'completed';
        const failed = reason !== 'completed';
        const silent = record(s, turnEnd.time, reply, failed);
        if (reason === 'reply-unavailable') {
          state.outbox = `⚠️ 本轮已结束，但未能读取回复正文。请查看原窗口或发送 /status ${id}，无需重复下发任务。`;
        } else if (!silent) {
          state.outbox = s.kind === 'dsh' && events ? buildNotice(s, events, turnEnd)
            : `${failed ? `⚠️ 异常结束（${reason}）` : '✅ 已完成'} · ${s.cwd || ''}\n${reply || '（没有可见的文字回复）'}`;
        }
        state.since = turnEnd.time + 1;
        state.status = 'done';
        state.workingSince = null;
        store.setJson(key, state);
        if (state.outbox) await flush();
        return;
      }
      if (result?.pending) return;
    }
    const status = live ? live.status || 'unknown' : error ? 'unavailable' : 'offline';
    if (status === 'offline' && !state.missingAt) {
      store.setJson(key, { ...state, missingAt: time });
      return;
    }
    if (status === 'offline' && time - state.missingAt < 10_000) return;
    const recovered = status !== 'offline' && state.missingAt;
    if (recovered) delete state.missingAt;
    const changed = status !== state.status;
    if (changed && status === 'blocked') await post('🟡 正在等待输入或授权，请检查原窗口。');
    if (changed && status === 'unavailable') await post('⚠️ Herdr 暂时无法连接，仍在跟踪原会话。');
    if (changed && status === 'offline' && !state.migrated) {
      await post('⚠️ 原会话已离线。没有另开会话。');
      if (flight) {
        schedules.complete(id, { failed: true });
        release(id, flight.since);
      }
    }
    if (live) delete state.migrated;
    if (live && ['offline', 'unavailable'].includes(state.status)) await post('🟢 原会话已重新连接。');
    if (status === 'working') {
      state.workingSince ??= time;
      if (!flight?.scheduled && (!state.progressAt || time - state.progressAt >= progressInterval)) {
        const sum = await summarize(s);
        const detail = sum.currentProgress?.slice(0, 350) || '';
        if (changed || detail !== state.detail) {
          await post(`🔵 工作中${detail ? ` · 最近动态：${detail}` : ''}`);
          state.detail = detail;
          state.lastChange = time;
        }
        state.progressAt = time;
      }
    } else state.workingSince = null;
    const start = flight?.since || state.workingSince;
    if (start && time - Math.max(start, state.lastChange || 0, state.warnedAt || 0) >= stallAfter) {
      await post(`⚠️ 已超过 30 分钟未观察到新进展，请检查原窗口。确认空闲后可用 /recover ${id} 查看恢复方式。`);
      state.warnedAt = time;
    }
    if (changed || recovered || status === 'working' || state.warnedAt === time) {
      store.setJson(key, { ...state, status });
    }
  }

  async function tick({ sessions, error }, at) {
    await watchOnce(tasks, { liveSessions: sessions, liveError: error, now: at,
      sessionCompletionFn: (id, opts) => read(id, { ...opts, first: true }), notify: taskNotice });
    const active = [...tasks.running(), ...tasks.unnotified()];
    for (const t of active) {
      if (t.session_id) {
        const meta = tasks.getMeta(t.id);
        schedules.linkTask({ ...t, _kind: meta?.kind, _terminalId: meta?.terminalId });
      }
      if (t.session_id && t.chat_id && !watched(t.chat_id, t.session_id)) {
        watch({ chatId: t.chat_id }, { sessionId: t.session_id, taskId: t.id, name: t.name,
          kind: tasks.getMeta(t.id)?.kind, cwd: t.cwd, paneId: t.pane_id }, t.created_at);
      }
    }
    for (const row of subscriptionsFor()) {
      if (row.allSince != null) {
        for (const s of sessions) {
          if (s.synthetic || !s.sessionId || row.exclude.includes(s.sessionId) ||
            row.targets.some(t => t.sessionId === s.sessionId)) continue;
          watch(row, s, row.allSince);
          row.targets.push(s);
        }
      }
      for (const target of row.targets) {
        if (target.finishOnly && !outstanding(target.sessionId)) {
          remove(row, target.sessionId);
          continue;
        }
        const live = sessions.find(s => s.sessionId === target.sessionId && !s.synthetic);
        const busy = active.some(t => t.session_id === target.sessionId && t.chat_id === row.chatId);
        try { await observe(row.chatId, target, live, error, row.allSince ?? at, busy); }
        catch (err) { log.warn(`监听 ${target.sessionId.slice(0, 8)} 失败：${err.message}`); }
      }
    }
  }
  return { tick, pending, release, begin, watch, watched, all, remove, describe, history, migrate, register,
    ids: () => new Set(subscriptionsFor().flatMap(row => row.targets.map(t => t.sessionId))) };
}
