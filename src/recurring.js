import { createHash, randomBytes } from 'node:crypto';
import { modelArgument } from './spawn-command.js';

const KEY = 'recurring:jobs:v1';
const HOUR = 3_600_000;
const USAGE = [
  '用法：/schedule add --name 名称 --every 30m [--agent grok|claude|codex|dsh] [--cwd 目录] [--model 模型] [--target 会话或#任务号] 巡检内容',
  '/schedule list · /schedule pause|resume|remove 名称或计划编号',
].join('\n');

function parseAdd(args) {
  const opts = {};
  let i = 0;
  while (args[i]?.startsWith('--')) {
    const flag = args[i++];
    if (flag === '--') break;
    const key = flag.slice(2);
    const arg = key === 'model' ? modelArgument(args, i) : { value: args[i], index: i };
    if (arg.error) return arg;
    const { value } = arg;
    i = arg.index + 1;
    if (!['name', 'every', 'agent', 'cwd', 'model', 'target'].includes(key)
      || Object.hasOwn(opts, key) || !value || value.startsWith('--')) {
      return { error: `参数无效或重复：${flag}\n${USAGE}` };
    }
    opts[key] = value;
  }
  const task = args.slice(i).join(' ').trim();
  if (!opts.name || !opts.every || !task) return { error: USAGE };
  const match = /^([1-9]\d*)([mhd])$/.exec(opts.every);
  const interval = match && Number(match[1]) * { m: 60_000, h: HOUR, d: 24 * HOUR }[match[2]];
  if (!Number.isSafeInteger(interval)) return { error: '间隔须为正整数加 m、h 或 d，例如 30m。' };
  if (opts.agent && !['grok', 'claude', 'codex', 'dsh'].includes(opts.agent)) {
    return { error: '不支持该代理，请选择 grok、claude、codex 或 dsh。' };
  }
  if (opts.target && opts.model) return { error: '已有会话不支持用 --model 切换模型。' };
  return { ...opts, task, interval };
}

function concrete(session) {
  return typeof session?.sessionId === 'string' && session.sessionId.trim() && !session.synthetic
    && !/^(?:grok|claude|codex|dsh)-pid-\d+$/.test(session.sessionId);
}

function targetOf({ sessionId, kind, cwd, taskId, sessionName }) {
  return { sessionId, kind, cwd, taskId, name: sessionName };
}

export function createRecurring({ store, resolve, spawn, send, notify, now = Date.now }) {
  const jobs = store.getJson(KEY, []) ?? [];
  const save = () => store.setJson(KEY, jobs);
  const list = (chatId) => jobs.filter((j) => j.chatId === chatId).map((j) => ({ ...j }));
  const creating = new Set();
  const dispatching = new Set();

  async function add(msg, args) {
    const { name, every, interval, task, target, agent, cwd, model, error } = parseAdd(args);
    if (error) return error;
    const { chatId, openId } = msg;
    const key = JSON.stringify([chatId, openId, name]);
    if (creating.has(key) || jobs.some((j) => j.chatId === chatId && j.openId === openId && j.name === name)) {
      return `计划「${name}」已存在。`;
    }
    creating.add(key);
    try {
      const result = target
        ? await resolve(target, msg)
        : await spawn({ name, agent: agent || 'grok', cwd, model, task }, msg);
      if (result?.error || (!target && !result?.ok)) return `创建失败：${result?.error || '无法启动代理'}`;
      const session = target ? result?.session : result;
      // Codex may create a rollout only after accepting the first prompt.
      // A tracked Herdr launch is already work in progress, never spawn twice.
      const pending = !target && session?.mode === 'herdr' && session.agent === 'codex' &&
        !session.sessionId && session.taskId && session.paneId && session.terminalId;
      if (!concrete(session) && !pending) return '无法确认真实会话 ID，未创建计划；请检查原窗口。';
      if (target && ((agent && session.kind !== agent) || (cwd && session.cwd !== cwd))) {
        return '目标会话的代理或目录不匹配，未创建计划。';
      }
      // Completion events carry only a session ID, so ownership must be unique.
      if (!pending && jobs.some((j) => j.sessionId === session.sessionId)) return '该会话已绑定其他计划。';
      const time = now();
      const job = {
        id: randomBytes(5).toString('hex'), name, chatId, openId, every, interval, task,
        sessionId: session.sessionId || null, taskId: session.taskId, kind: session.kind || session.agent || agent || 'grok',
        ...(pending && { paneId: session.paneId, terminalId: session.terminalId }),
        sessionName: session.name || name, cwd: session.cwd || cwd || '', model: session.model || model,
        paused: false, running: !target, startedAt: target ? null : session.startedAt || time, nextAt: time + interval,
        launchTaskId: target ? null : session.taskId,
      };
      jobs.push(job);
      save();
      if (pending) return `已创建计划 #${job.id}「${name}」，首轮已启动，等待任务 #${job.taskId} 确认原会话。`;
      return `已创建计划 #${job.id}「${name}」，每 ${every} 执行，${job.kind} 会话 ${job.sessionId}。${job.model ? `模型：${job.model}。` : ''}${target ? '' : '首轮已启动。'}`;
    } finally {
      creating.delete(key);
    }
  }

  async function command(msg, [action = 'list', ...args] = []) {
    if (msg.chatType !== 'p2p' || !msg.openId || !msg.chatId) return '仅允许身份明确的私聊用户管理巡检计划。';
    if (action === 'add') {
      try { return await add(msg, args); }
      catch (err) { return `创建失败：${err.message || err}`; }
    }
    const owned = jobs.filter((j) => j.chatId === msg.chatId && j.openId === msg.openId);
    if (action === 'list' && !args.length) {
      return owned.map((j) => {
        const status = j.paused ? '已暂停' : j.running ? '执行中' : '等待中';
        const ref = j.sessionId || `等待任务 #${j.taskId} 确认会话`;
        return `#${j.id} ${j.name} · 每 ${j.every} · ${status} · ${j.kind} ${ref}${j.paused ? '' : ' · 下次 ' + new Date(j.nextAt).toLocaleString('zh-CN')}`;
      }).join('\n') || '暂无巡检计划。';
    }
    if (!['pause', 'resume', 'remove'].includes(action) || args.length !== 1) return USAGE;
    const [ref] = args;
    const matches = owned.filter((j) => j.id === ref.replace(/^#/, '') || j.name === ref);
    if (!matches.length) return '找不到该巡检计划。';
    if (matches.length > 1) return '匹配到多个计划，请指定计划编号。';
    const [job] = matches;
    if (action === 'remove') jobs.splice(jobs.indexOf(job), 1);
    else {
      if (action === 'resume' && job.paused) job.nextAt = now() + job.interval;
      job.paused = action === 'pause';
    }
    save();
    return `已${{ pause: '暂停', resume: '恢复', remove: '删除' }[action]}计划「${job.name}」。`;
  }

  async function alert(job, reason) {
    const time = now();
    if (job.lastAlertAt != null && time - job.lastAlertAt < HOUR) return;
    job.lastAlertAt = time;
    save();
    try { await notify(job.chatId, `⚠️ 巡检「${job.name}」：${reason}`, targetOf(job)); }
    catch { /* A notification outage must not cause another dispatch. */ }
  }

  async function run(job) {
    const time = now();
    if (job.paused) return;
    if (job.running) {
      if (time - job.startedAt >= Math.min(2 * job.interval, 2 * HOUR)) {
        await alert(job, '上一轮长时间未完成，请检查原窗口。');
      }
      return;
    }
    if (job.nextAt > time || dispatching.has(job)) return;
    dispatching.add(job);
    const msg = { chatId: job.chatId, openId: job.openId, chatType: 'p2p' };
    try {
      // Never re-resolve the fuzzy selector. A concurrent resume sets a new due time.
      let found;
      try { found = await resolve(job.sessionId, msg); }
      catch (err) { found = { error: err?.message || String(err) }; }
      if (job.paused || job.nextAt > time || !jobs.includes(job)) return;
      // Advance past all missed slots in one step.
      job.nextAt += (Math.floor((time - job.nextAt) / job.interval) + 1) * job.interval;
      const live = found?.session;
      if (found?.error || !concrete(live) || live.sessionId !== job.sessionId
        || (live.kind && live.kind !== job.kind) || (live.cwd && job.cwd && live.cwd !== job.cwd)) {
        throw new Error(found?.error || '原会话不可用或身份不匹配。');
      }
      // A crash after submission must leave a durable claim, not replay the turn.
      job.running = true;
      job.startedAt = now();
      save();
      const result = await send({ ...live, ...targetOf(job) }, job.task, msg);
      if (result?.uncertain) {
        await alert(job, '投递结果未知，请核对原窗口。不会自动重发。');
        return;
      }
      if (!result?.ok || result.busy || result.error) {
        throw new Error(result?.error || (result?.busy ? '原会话忙碌。' : '下发失败。'));
      }
    } catch (err) {
      if (jobs.includes(job)) {
        job.running = false;
        job.startedAt = null;
        save();
        await alert(job, err?.message || String(err));
      }
    } finally {
      dispatching.delete(job);
    }
  }

  async function tick() {
    await Promise.all(jobs.map(run));
  }

  function linkTask(task) {
    const job = jobs.find(j => !j.sessionId && j.launchTaskId === task.id);
    if (!job || job.chatId !== task.chat_id || job.kind !== task._kind ||
        job.paneId !== task.pane_id || job.terminalId !== task._terminalId) return;
    if (concrete({ sessionId: task.session_id }) && !jobs.some(j => j.sessionId === task.session_id)) {
      job.sessionId = task.session_id;
    } else if (task.status && task.status !== 'running') {
      // The first task's failure notice is delivered by the supervisor.
      // No repeat is possible without a proven session.
      job.paused = true;
    } else return;
    save();
  }

  function complete(sessionId, { reply, failed, time, launchTaskId, scheduledSince }) {
    const job = jobs.find((j) => j.sessionId === sessionId && j.running);
    if (!job) return { silent: false };
    if (time != null) {
      const launch = launchTaskId != null && job.launchTaskId === launchTaskId;
      const submitted = scheduledSince != null && scheduledSince >= job.startedAt && time >= scheduledSince;
      if (!launch && !submitted) return { silent: false };
    }
    job.launchTaskId = null;
    job.running = false;
    job.startedAt = null;
    const text = String(reply ?? '').trim();
    const digest = !failed && text ? createHash('sha256').update(text).digest('hex') : null;
    const unchanged = /^(?:NO_CHANGE|无变化|无变更|没有变化|暂无变化)[。.!！]?$/i.test(text);
    const silent = Boolean(digest && (unchanged || digest === job.lastDigest));
    job.lastDigest = digest;
    save();
    return { silent };
  }

  return { command, tick, complete, list, linkTask };
}
