import { enqueue } from './queue.js';
import { detectSessionKind, resolveSession, sessionLabel, summarizeSession, readSessionCompletion } from './sessions.js';
import { bindChatReply, bindMessageSession, resolveReplySession, formatSessionBadge } from './reply-routing.js';
import { inferIntent } from './intent.js';
import { createRecurring } from './recurring.js';
import { createMonitor } from './monitor.js';
import { log } from './log.js';

export function canControl(msg, { adminOpenIds }, ownerChatId) {
  if (!msg?.openId || !msg.chatId || msg.chatType !== 'p2p') return false;
  return adminOpenIds.length ? adminOpenIds.includes(msg.openId) : msg.chatId === ownerChatId;
}

const denied = '⛔ 仅允许授权私聊管理本机 agent。';
const offline = '原会话已离线或未找到，未发送。请在 Herdr 恢复原会话后重试。';
const match = (s, t) => s.sessionId === t.sessionId && (!t.kind || t.kind === s.kind);
const queueKey = id => `control:queue:${id}`;
const recentKey = chat => `control:recent:${chat}`;
const pin = ({ sessionId, kind, name, cwd, taskId, paneId, terminalId, pid }) =>
  ({ sessionId, kind, name, cwd, taskId, paneId, terminalId, pid });

/** One entry point for user, tool and timer assignments. Never create a worker on a failed send. */
export function createControl({
  store, tasks, discover, submit, deliver, authorized, spawn, now = Date.now,
  summarize = summarizeSession, read = readSessionCompletion,
}) {
  let scanning;
  function remember(session, alias) {
    if (!session.sessionId || session.synthetic) return;
    const key = `control:agent:${session.sessionId}`;
    const old = store.getJson(key);
    const row = { ...pin(session), alias: alias || old?.alias };
    if (JSON.stringify(row) === JSON.stringify(old)) return;
    store.setJson(key, row);
    if ((row.name || row.alias) && (!old || row.alias !== old.alias || row.name !== old.name)) {
      const names = store.getJson('control:named', []).filter(id => id !== session.sessionId);
      store.setJson('control:named', [session.sessionId, ...names].slice(0, 500));
    }
  }

  function withOffline(sessions) {
    const available = new Set(sessions.map(s => s.sessionId));
    const offlineRows = store.getJson('control:named', []).filter(id => !available.has(id))
      .map(id => store.getJson(`control:agent:${id}`)).filter(Boolean)
      .map(s => ({ ...s, name: s.alias || s.name, offline: true }));
    return [...sessions, ...offlineRows];
  }

  async function snapshot() {
    if (!scanning) scanning = discover().finally(() => { scanning = null; });
    const { sessions, error } = await scanning;
    const recent = tasks.recent(200);
    const rows = sessions.map(s => {
      const task = recent.find(t => t.session_id === s.sessionId);
      const saved = store.getJson(`control:agent:${s.sessionId}`);
      const row = { ...s, name: saved?.alias || task?.name || s.name || saved?.name,
        taskId: task?.id ?? saved?.taskId };
      remember(row);
      return row;
    });
    return { sessions: rows, error };
  }

  async function resolve(ref, msg) {
    if (!authorized(msg)) return { error: denied };
    const { sessions } = await snapshot();
    const taskRef = /^#(\d+)$/.exec(ref);
    if (taskRef) {
      const task = tasks.get(+taskRef[1]);
      if (!task || (task.chat_id && task.chat_id !== msg.chatId)) return { error: `找不到任务 ${ref}` };
      if (!task.session_id) return { error: `任务 ${ref} 尚未关联会话，请稍后重试。` };
      const live = sessions.find(s => s.sessionId === task.session_id);
      const saved = store.getJson(`control:agent:${task.session_id}`);
      return { session: { ...(live || saved || { kind: tasks.getMeta?.(task.id)?.kind || detectSessionKind(task.session_id) }),
        sessionId: task.session_id, cwd: task.cwd, taskId: task.id, name: task.name, offline: !live } };
    }
    const key = String(ref).toLowerCase();
    const exact = withOffline(sessions).filter(s => [s.sessionId, !s.offline && s.paneId, s.name]
      .some(x => x && x.toLowerCase() === key));
    if (exact.length === 1) return { session: exact[0] };
    if (exact.length > 1) return { error: '匹配到多个会话，请用完整 ID。', sessions: exact };
    return resolveSession(ref, sessions);
  }

  async function notify(chatId, text, target) {
    const ids = await deliver(chatId, text);
    if (target && (target.sessionId || target.taskId)) {
      if (!bindMessageSession(store, ids, { ...target, chatId })) throw Error('飞书未返回消息 ID');
      if (target.sessionId) {
        const key = recentKey(chatId);
        const rest = store.getJson(key, []).filter(r => r.sessionId !== target.sessionId);
        store.setJson(key, [{ sessionId: target.sessionId, ts: now() }, ...rest.slice(0, 19)]);
      }
    }
    return ids;
  }

  const schedules = createRecurring({
    store, now, notify,
    resolve: async (ref, msg) => {
      const result = await resolve(ref, msg);
      const s = result.session;
      if (s && (s.offline || (!s.paneId && s.kind !== 'dsh'))) return { error: offline };
      return result;
    },
    spawn: (input, msg) => authorized(msg) ? spawn(input, msg) : { error: denied },
    send: (s, text, msg) => send(s, text, msg, { scheduled: true }),
  });
  const monitor = createMonitor({ store, tasks, now, notify, read, summarize, schedules });

  async function dispatch(s, text, msg, { scheduled, submit: enter = true, queued } = {}) {
    if (!authorized(msg)) return { ok: false, error: denied };
    const { sessions } = await snapshot();
    const candidates = sessions.filter(row => match(row, s));
    if (candidates.length !== 1) return { ok: false, error: offline };
    const live = candidates[0];
    if (live.synthetic || (!live.paneId && live.kind !== 'dsh')) {
      return { ok: false, error: '该会话仅可查看，无法核对 Herdr 交互窗口。未启动后台进程。' };
    }
    if ((s.terminalId && live.terminalId !== s.terminalId) || (s.pid && live.pid !== s.pid)) {
      return { ok: false, error: '窗口或进程已变化，指令未发送，请重新核对。' };
    }
    if (live.status === 'blocked') return { ok: false, error: '原窗口正在等待确认，请先在原窗口处理。' };
    const key = queueKey(s.sessionId);
    const waiting = store.getJson(key, []);
    const busy = live.status === 'working' || monitor.pending(s.sessionId)
      || tasks.running().some(t => t.session_id === s.sessionId);
    if (busy || (!queued && waiting.length)) {
      if (scheduled || queued || !enter) return { ok: false, busy: true, error: '原会话忙碌' };
      if (waiting.length >= 10) return { ok: false, error: '排队已满，请等待当前任务完成。' };
      monitor.watch(msg, live);
      waiting.push({ target: pin(live), text, msg: { chatId: msg.chatId, openId: msg.openId, chatType: msg.chatType }, ts: now() });
      store.setJson(key, waiting);
      return { ok: true, queued: true, sessionId: s.sessionId };
    }
    // Claim before I/O. If Deputy dies mid-call we cannot safely replay an interactive prompt.
    if (queued) store.setJson(key, waiting.slice(1));
    const started = now();
    if (enter) monitor.begin(msg, live, started, scheduled, queued);
    try {
      const result = await submit(live, text, { submit: enter });
      // The final identity/readiness check may see a turn that started
      // after the snapshot. Only an explicit pre-write refusal is replayable.
      if (queued && result?.busy && !result.ok && !result.uncertain) store.setJson(key, waiting);
      if (((!result?.ok && !result?.uncertain) || result.reply) && enter) monitor.release(live.sessionId, started);
      return { ...result, sessionId: live.sessionId };
    } catch (err) {
      // Unknown delivery outcome: hold the session until the next observed turn.
      return { ok: false, uncertain: true, error: `无法确认投递结果，请先核对原窗口：${err.message}` };
    }
  }

  function send(s, text, msg, opts = {}) {
    if (!s?.sessionId || !text?.trim()) return { ok: false, error: '缺少目标会话或指令' };
    return enqueue(`agent:${s.sessionId}`, () => dispatch(s, text, msg, opts));
  }

  async function drain(id) {
    const key = queueKey(id);
    if (!store.getJson(key, []).length) return;
    await enqueue(`agent:${id}`, async () => {
      const waiting = store.getJson(key, []);
      const item = waiting[0];
      if (!item) return;
      const result = now() - item.ts > 30 * 60_000 ? { error: '排队超过 30 分钟，未发送。' }
        : await dispatch(item.target, item.text, item.msg, { queued: true });
      if (result.busy && !result.uncertain) return;
      if (store.getJson(key, []).length === waiting.length) store.setJson(key, waiting.slice(1));
      await notify(item.msg.chatId, result.ok ? `✅ 已将排队指令发送到 ${formatSessionBadge(item.target)}`
        : `⚠️ ${result.error}`, item.target);
    });
  }

  async function forward(msg, target, instruction) {
    const result = await send(target, instruction, msg);
    const title = formatSessionBadge(target);
    const text = !result.ok ? `⚠️ ${title}：${result.error}` : result.queued
      ? `⏳ ${title} 正在工作，指令已排队（30 分钟内有效）。`
      : result.reply || `✅ 已发送到 ${title} 的原窗口，完成后会通知你。`;
    await notify(msg.chatId, text, target);
    return result;
  }

  async function route(msg, text) {
    const bound = resolveReplySession(store, msg);
    if (!authorized(msg)) {
      await deliver(msg.chatId, denied);
      return true;
    }
    if (bound?.main) return false;
    if (bound) {
      const found = bound.error || bound.sessionId ? { session: bound, error: bound.error }
        : await resolve(`#${bound.taskId}`, msg);
      if (found.error) await deliver(msg.chatId, found.error);
      else await forward(msg, found.session, text);
      return true;
    }
    if (msg.parentId || msg.rootId) {
      await deliver(msg.chatId, '未找到引用消息的会话绑定，请使用 /send <会话> <指令>，或 /chat <内容> 与主助手对话。');
      return true;
    }
    const { sessions } = await snapshot();
    const intent = inferIntent(text, { sessions: withOffline(sessions), recent: store.getJson(recentKey(msg.chatId), []), now: now() });
    if (intent.action === 'chat') return false;
    if (intent.action === 'send') await forward(msg, intent.session, intent.instruction);
    else if (intent.action === 'status') await status(msg, intent.session);
    else if (intent.action === 'list') await deliver(msg.chatId, await list(msg));
    else await deliver(msg.chatId, intent.message);
    return true;
  }

  async function status(msg, session, history = false) {
    const sum = await summarize(session);
    const lines = [sessionLabel(session)];
    if (sum.error) lines.push(`⚠️ ${sum.error}`);
    else lines.push(`最近指令：${sum.lastUserText || '（无）'}`, `最近回复：${sum.lastAssistantText || '（无）'}`,
      ...(sum.recentTools?.length ? [`最近工具：${sum.recentTools.map(t => t.name).join(', ')}`] : []));
    if (history) lines.push(...monitor.history(session.sessionId).map(e => `${new Date(e.time).toLocaleString()} · ${e.reply}`));
    await notify(msg.chatId, lines.join('\n').slice(0, 12000), session);
  }

  async function list(msg) {
    const { sessions, error } = await snapshot();
    const plans = schedules.list(msg.chatId);
    const rows = sessions.map(s => {
      const plan = plans.find(j => j.sessionId === s.sessionId);
      return `· ${sessionLabel(s)}${monitor.watched(msg.chatId, s.sessionId) ? ' · 🔔' : ''}` +
        (plan ? ` · ${plan.name} ${plan.paused ? '已暂停' : `每 ${plan.every}`}` : '');
    });
    const running = tasks.running().filter(t => !t.chat_id || t.chat_id === msg.chatId);
    for (const task of running) {
      if (!sessions.some(s => s.sessionId === task.session_id)) rows.push(`· #${task.id} ${task.name} · ${task.pane_id} · ${task.cwd}`);
    }
    return [`本机 ${sessions.length} 个会话，${running.length} 个后台任务`,
      ...(error ? [`⚠️ Herdr：${error}`] : []), ...rows,
      '/status <会话> · /watch all · /send <名字、ID 或 #任务号> <内容>'].join('\n');
  }

  function recover(msg, target, confirmed) {
    return enqueue(`agent:${target.sessionId}`, async () => {
      const id = target.sessionId;
      const { sessions, error } = await snapshot();
      const live = sessions.filter(s => match(s, target));
      const s = live[0];
      if (error || live.length !== 1 || s.synthetic || !s.terminalId || s.terminalId !== target.terminalId ||
          s.pid !== target.pid || !['idle', 'done'].includes(s.status) || tasks.running().some(t => t.session_id === id)) {
        return deliver(msg.chatId, '窗口未空闲、身份已变化或仍有任务，未解除跟踪。');
      }
      const pending = monitor.pending(id);
      const items = store.getJson(queueKey(id), []);
      if ((pending && pending.chatId !== msg.chatId) || items.some(item => item.msg.chatId !== msg.chatId)) {
        return deliver(msg.chatId, '请在发起指令的私聊中处理。');
      }
      if (!confirmed) return deliver(msg.chatId, `请先核对原窗口。发送 /recover ${id} --confirm 将取消 ${items.length} 条排队指令，不会重发。`);
      if (pending) monitor.release(id, pending.since);
      store.setJson(queueKey(id), []);
      if (schedules.list(msg.chatId).some(job => job.sessionId === id && job.openId === msg.openId)) {
        schedules.complete(id, { failed: true });
      }
      return notify(msg.chatId, `已解除投递等待，取消 ${items.length} 条排队指令，未重发。`, s);
    });
  }

  async function command(msg, name, args, text) {
    if (!authorized(msg)) return deliver(msg.chatId, denied);
    if (name === '/agents') return deliver(msg.chatId, await list(msg));
    if (['/schedule', '/pause', '/resume'].includes(name)) {
      const params = name === '/schedule' ? args : [name.slice(1), ...args];
      const response = await schedules.command(msg, params);
      const job = schedules.list(msg.chatId).find(j => response.includes(`#${j.id}`));
      return notify(msg.chatId, response, params[0] === 'add' ? job : null);
    }
    const ref = args[0];
    if (name === '/watch' || name === '/unwatch') {
      if (!ref && name === '/watch') return deliver(msg.chatId, monitor.describe(msg.chatId));
      if (ref === 'all') {
        monitor.all(msg, name === '/watch');
        return deliver(msg.chatId, name === '/watch' ? '已监听所有当前和后续会话。' : '已取消全部主动订阅。');
      }
    }
    if (!ref) return deliver(msg.chatId, `用法：${name} <名字、ID 或 #任务号>`);
    const found = await resolve(ref, msg);
    if (found.error && name === '/unwatch' && monitor.remove(msg, ref)) return deliver(msg.chatId, '已取消监听。');
    if (found.error) return deliver(msg.chatId, [found.error, ...(found.sessions || []).map(sessionLabel)].join('\n'));
    const s = found.session;
    if (name === '/recover') return recover(msg, s, args.length === 2 && args[1] === '--confirm');
    if (name === '/status' || name === '/history') return status(msg, s, name === '/history');
    if (name === '/send') return forward(msg, s, text.replace(/^\S+\s+\S+\s*/, ''));
    if (name === '/name') {
      if (!/^[\p{L}\d_-]{1,40}$/u.test(args[1] || '') || args.length !== 2) return deliver(msg.chatId, '用法：/name <会话> <名称>');
      if (s.synthetic) return deliver(msg.chatId, '尚未核对到原生会话 ID，无法命名。');
      remember({ ...s, name: args[1] }, args[1]);
      return notify(msg.chatId, `会话已命名为 ${args[1]}`, s);
    }
    if (s.synthetic) return deliver(msg.chatId, '尚未核对到原生会话 ID，无法监听。');
    if (name === '/watch') monitor.watch(msg, s);
    else monitor.remove(msg, s.sessionId);
    return notify(msg.chatId, `${name === '/watch' ? '已监听' : '已取消监听'}：${sessionLabel(s)}`, s);
  }

  let running = false;
  async function tick({ runTimers = true } = {}) {
    if (running) return;
    running = true;
    try {
      const at = now();
      const live = await snapshot();
      await monitor.tick(live, at);
      if (!live.error) await Promise.all([...monitor.ids()].map(id =>
        drain(id).catch(err => log.warn('排队指令处理异常:', err.message))));
    } catch (err) {
      log.warn('会话巡检异常:', err.message);
    } finally { running = false; }
    if (runTimers) await schedules.tick();
  }
  return { tick, snapshot, resolve, route, send, notify, command, authorized, schedules,
    bindChat: (msg, ids) => bindChatReply(store, ids, msg.chatId),
    watch: monitor.watch, register: monitor.register, migrate: monitor.migrate };
}
