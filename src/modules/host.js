import { bindModuleReply } from '../reply-routing.js';
import { loadModuleRegistry } from './registry.js';

function latestSlot(times, t) {
  let latest = -Infinity;
  for (const time of times) {
    const [h, m] = time.split(':').map(Number);
    const d = new Date(t);
    d.setHours(h, m, 0, 0);
    if (+d > t) d.setDate(d.getDate() - 1);
    latest = Math.max(latest, +d);
  }
  return latest;
}

export function createModuleHost({ configPath, dataRoot, store, deliver, sendText, bindReply = bindModuleReply,
  resolveChatId, rpc, runner, outputPolicy, reservedCommands = () => new Set(), log, now = Date.now,
  maxQueuePerModule = 10, atGraceMs = 6 * 3600000 }) {
  const queues = new Map();
  const states = new Map();
  let mods = new Map(), errors = [], ticking = false, stopped = true;
  const warn = err => log?.warn?.('模块处理异常', err.message);
  const key = id => 'mod:state:' + id;
  function reload() {
    const result = loadModuleRegistry({ configPath, defaultDataRoot: dataRoot, reservedCommands });
    mods = new Map(result.modules.map(m => [m.id, m]));
    errors = result.errors;
    for (const error of errors) log?.warn?.(error);
    for (const id of mods.keys()) {
      if (!states.has(id)) states.set(id, store.getJson(key(id)) ?? { paused: false, modeOverride: null,
        consecutiveFailures: 0, backoffUntil: 0, lastAlertAt: null, jobs: {} });
    }
  }
  function jobRecord(state, job) {
    if (!Object.hasOwn(state.jobs, job)) state.jobs[job] = {};
    return state.jobs[job];
  }
  function change(id, fn) {
    const state = states.get(id);
    const before = JSON.stringify(state);
    fn(state);
    if (JSON.stringify(state) !== before) store.setJson(key(id), state);
  }
  function enabled() { return [...mods.values()].filter(m => m.enabled && !states.get(m.id).paused); }
  function matchCommand(head) { return enabled().find(m => m.commands.includes(head)); }
  function listCommands() { return enabled().flatMap(m => m.commands.map(name => ({ name, moduleId: m.id }))); }

  // The head remains in the queue until completion, including delivery and bookkeeping.
  async function drain(id, queue) {
    while (!stopped && queue.length) {
      const { work, mod } = queue[0];
      try { if (mods.get(id) === mod && !states.get(id).paused) await work(); }
      catch (err) { warn(err); }
      queue.shift();
    }
    queues.delete(id);
  }
  function submit(mod, work, job) {
    if (stopped) return false;
    const queue = queues.get(mod.id) || [];
    if (job ? queue.some(x => x.job === job) : queue.length >= maxQueuePerModule) return false;
    queue.push({ mod, work, job });
    if (queue.length === 1) {
      queues.set(mod.id, queue);
      queueMicrotask(() => drain(mod.id, queue));
    }
    return true;
  }
  async function publish(mod, res) {
    if (!res.outputs?.length) return;
    outputPolicy.enqueue(mod, res.outputs, { modeOverride: states.get(mod.id).modeOverride });
    await outputPolicy.flush(mods);
  }
  function schedule(mod, spec, chatId) {
    const { job, timeoutMs } = spec;
    return submit(mod, async () => {
      let res;
      try {
        res = await runner.run({ mod, request: { type: 'schedule', job }, timeoutMs });
        if (!stopped && res.ok) await publish(mod, res);
      } catch (err) { res = { ok: false, error: err.message }; }
      if (stopped) return;
      const t = now();
      let alertChat;
      change(mod.id, state => {
        const record = jobRecord(state, job);
        Object.assign(record, { lastRunAt: t, lastOk: res.ok, lastError: res.error ?? null });
        state.consecutiveFailures = res.ok ? 0 : state.consecutiveFailures + 1;
        state.backoffUntil = res.ok ? 0 : t + 60000 * [1, 5, 15][Math.min(2, state.consecutiveFailures - 1)];
        if (state.consecutiveFailures >= 3 && (state.lastAlertAt == null || t - state.lastAlertAt >= 3600000)) {
          alertChat = mod.output.chatId || resolveChatId?.();
          if (alertChat) state.lastAlertAt = t;
        }
      });
      const summary = mod.id + ' / ' + job + (res.ok ? ' 执行成功' : ' 执行失败：' + res.error);
      if (alertChat) await deliver(alertChat, summary, { title: '模块连续失败', template: 'red' });
      if (chatId) await sendText(chatId, summary);
    }, job);
  }
  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      await outputPolicy.flush(mods);
      if (stopped) return;
      const t = now();
      for (const mod of enabled()) {
        if (states.get(mod.id).backoffUntil > t) continue;
        for (const spec of mod.schedules) {
          const { job, everyMs, at } = spec;
          const record = states.get(mod.id).jobs[job];
          const next = record?.nextAt ?? t;
          const slot = at && latestSlot(at, t);
          if (at ? slot === record?.lastSlot || t - slot > atGraceMs : next > t) continue;
          change(mod.id, state => {
            const jobState = jobRecord(state, job);
            if (at) jobState.lastSlot = slot;
            else jobState.nextAt = next + (Math.floor((t - next) / everyMs) + 1) * everyMs;
          });
          schedule(mod, spec);
        }
      }
    } catch (err) { warn(err); }
    finally { ticking = false; }
  }

  function interactive(mod, msg, request) {
    const chatId = msg.chatId;
    const accepted = submit(mod, async () => {
      const res = await runner.run({ mod, request: { ...request, chat: { chatId, chatType: msg.chatType } }, timeoutMs: 120000 });
      if (stopped) return;
      if (!res.ok) return sendText(chatId, res.error);
      if (res.reply) {
        const { markdown, title, template, footer } = res.reply;
        const ids = await deliver(chatId, markdown, { title, template, footer });
        const replyContext = res.reply.replyContext ?? request.replyContext;
        if (replyContext != null || request.type === 'reply') bindReply(store, ids, { moduleId: mod.id, chatId, replyContext, now: now() });
      }
      await publish(mod, res);
    });
    if (!accepted) Promise.resolve(sendText(chatId, '模块繁忙，请稍后重试。')).catch(warn);
    return true;
  }
  function handleCommand(msg, head, args, rawText) {
    const mod = matchCommand(head);
    return !!mod && interactive(mod, msg, { type: 'command', command: head, args, rawText });
  }
  function handleReply(msg, binding, text) {
    const mod = enabled().find(m => m.id === binding.moduleId);
    if (!mod) {
      Promise.resolve(sendText(msg.chatId, '模块已暂停或不可用。')).catch(warn);
      return true;
    }
    return interactive(mod, msg, { type: 'reply', text, replyContext: binding.replyContext });
  }
  function describe(mod) {
    const state = states.get(mod.id);
    return [mod.id, !mod.enabled ? '未启用' : state.paused ? '已暂停' : '已启用', state.modeOverride ?? mod.output.mode, ...mod.commands].join(' ');
  }
  async function command(msg, [action = 'list', id, value]) {
    const say = text => sendText(msg.chatId, text);
    if (action === 'reload') reload();
    if (action === 'list' || action === 'reload') return say([...(action === 'reload' ? ['已重新加载'] : []),
      ...[...mods.values()].map(describe), ...errors].join('\n') || '暂无模块');
    const mod = mods.get(id);
    if (!mod) return say('未找到模块');
    const state = states.get(id);
    if (action === 'status') {
      const recent = store.recentModuleDryRuns(id, 5).map(r => new Date(r.created_at).toLocaleString() + ' ' + JSON.parse(r.payload_json).title);
      return say([describe(mod), ...mod.schedules.map(s => s.job + '：' + JSON.stringify(state.jobs[s.job] || '尚未执行')),
        '发件箱：' + JSON.stringify(store.moduleOutboxSummary(id)), '最近试运行：', ...recent].join('\n'));
    }
    if (action === 'run') {
      const spec = mod.schedules.find(s => s.job === value);
      if (!spec || !mod.enabled || state.paused) return say('任务不存在或模块不可用');
      return say(schedule(mod, spec, msg.chatId) ? '已入队执行：' + value : '任务已在队列中');
    }
    if (action === 'pause' || action === 'resume') change(id, s => { s.paused = action === 'pause'; });
    else if (action === 'mode' && ['dry-run', 'live', 'muted'].includes(value)) change(id, s => { s.modeOverride = value; });
    else return say('用法：/mod list|status|run|pause|resume|mode|reload');
    return say(describe(mod));
  }
  function prune() {
    for (const mod of mods.values()) {
      const before = now() - mod.output.dedupeTtlDays * 86400000;
      store.pruneModuleOutbox(mod.id, before);
      store.pruneModuleReplyBindings(mod.id, before);
    }
  }
  async function start() {
    try { await rpc?.start(); }
    catch (err) { log?.warn?.('模块 AI 网关不可用', err.message); }
    reload();
    stopped = false;
  }
  function stop() {
    stopped = true;
    for (const queue of queues.values()) queue.length = 0;
    queues.clear();
    runner.abortAll();
    rpc?.close();
  }
  return { start, stop, tick, prune, command, matchCommand, handleCommand, handleReply, listCommands };
}
