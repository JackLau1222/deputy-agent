import { log } from './log.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { listAgentsAsync, panePidAsync } from './herdr.js';
import { listSessions, findSessionByPid, readCompletion } from './dsh.js';
import {
  decideTaskState,
  buildTaskNotice,
  statArtifact,
  TASK_RUNNING,
  TASK_DONE, TASK_GONE, TASK_TIMEOUT,
} from './tasks.js';

/**
 * Background-task supervisor.
 *
 * Polls every task started from chat and turns "the agent finished" into one
 * Feishu message. This exists because the proxy cannot sit and wait: waiting
 * burns its step budget, and a task that outlives the process would be lost
 * anyway.
 *
 * Two independent signals decide completion:
 *
 *  - the transcript, which is written by dsh and survives the agent exiting
 *  - herdr's `completion_seq`, which only moves when an agent finishes a prompt
 *
 * The transcript wins when both are available because it carries the actual
 * conclusion; herdr covers the window where the transcript has not been
 * flushed yet.
 *
 * Cost per idle tick is one `herdr agent list`; nothing is decompressed until
 * a task is actually tracked.
 */

/** Give up delivering after this many failures instead of retrying forever. */
const MAX_DELIVER_ATTEMPTS = 5;
const attempts = new Map();

export function terminalStatus(spawnId, { dir = path.join(config.dataDir, 'spawns'), kill = process.kill } = {}) {
  if (!/^[a-zA-Z0-9_-]+$/.test(spawnId)) return { pid: null };
  const prefix = path.join(dir, spawnId);
  const read = (suffix) => {
    try { return fs.readFileSync(prefix + suffix, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
  };
  const pid = Number(read('.pid'));
  let alive = false;
  if (Number.isSafeInteger(pid) && pid > 0) {
    try { kill(pid, 0); alive = true; }
    catch (e) { if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e; alive = e.code === 'EPERM'; }
  }
  // Read completion last: the launcher publishes it atomically before removing the pid.
  const done = read('.done.json');
  return { pid: pid > 0 ? pid : null, alive, exitCode: done ? JSON.parse(done).exitCode : undefined };
}

function terminalOutcome({ exitCode, pid, alive }, age, timeoutMs) {
  if (Number.isInteger(exitCode)) return { status: TASK_DONE, reason: exitCode === 0 ? 'completed' : `exit-${exitCode}`, result: `终端窗口会话已结束（exit ${exitCode}）` };
  if (pid && !alive) return { status: TASK_GONE, reason: 'closed', result: '终端窗口已关闭' };
  if (!pid && age > 30_000) return { status: TASK_GONE, reason: 'no-pid', result: '终端启动后未检测到进程' };
  if (age > timeoutMs) return { status: TASK_TIMEOUT, reason: 'timeout', result: '终端会话跟踪超时' };
  return null;
}

/** Resolve pane → pid → dsh session. Persisted, so it is only done once. */
async function resolveSession(task, { panePidFn, sessionsFn }) {
  const { pid, error } = await panePidFn(task.pane_id);
  if (error) return { error };
  const session = findSessionByPid(pid, sessionsFn());
  if (!session) return { error: `pane 的 pid ${pid} 不在 dsh 会话表里` };
  return { sessionId: session.sessionId, pid };
}

async function deliver(task, tasks, notify) {
  const state = task.status === TASK_RUNNING ? null : task.status;
  if (!state) return false;

  const artifact = statArtifact(task.artifact);
  const text = buildTaskNotice(task, {
    state,
    reason: task.reason ?? 'completed',
    reply: task.result ?? '',
    artifactPath: artifact ? task.artifact : null,
  });

  const chatId = task.chat_id;
  if (!chatId) {
    log.warn(`任务 #${task.id} 没有可投递的会话，跳过通知`);
    return false;
  }

  try {
    await notify(chatId, text);
    tasks.markNotified(task.id);
    attempts.delete(task.id);
    log.info(`任务完成通知 → #${task.id} ${task.name ?? ''}（${state}）`);
    return true;
  } catch (err) {
    const n = (attempts.get(task.id) ?? 0) + 1;
    if (n >= MAX_DELIVER_ATTEMPTS) {
      // A permanently broken chat id must not turn into a message every 10s.
      attempts.delete(task.id);
      tasks.markNotified(task.id);
      log.error(`任务 #${task.id} 通知连续失败 ${n} 次，已放弃:`, err?.message ?? err);
    } else {
      attempts.set(task.id, n);
      log.error(`任务 #${task.id} 通知失败（第 ${n} 次）:`, err?.message ?? err);
    }
    return false;
  }
}

/**
 * One supervisor pass. Exported so tests can drive it with fake herdr/dsh.
 */
export async function watchOnce(tasks, deps = {}) {
  const {
    notify = async () => {},
    now = Date.now(),
    listAgentsFn = listAgentsAsync,
    panePidFn = panePidAsync,
    sessionsFn = listSessions,
    terminalStatusFn = terminalStatus,
    completionFn = readCompletion,
  } = deps;

  const result = { checked: 0, finished: [] };

  // Anything that finished while we were down still owes the user a message.
  for (const stale of tasks.unnotified()) {
    await deliver(stale, tasks, notify);
  }

  const running = tasks.running();
  result.checked = running.length;
  if (!running.length) return result;

  const finish = async (task, outcome) => {
    tasks.finish(task.id, outcome);
    Object.assign(task, outcome);
    result.finished.push({ id: task.id, state: outcome.status });
    await deliver(task, tasks, notify);
  };
  const herdrTasks = [];
  for (const task of running) {
    if (!String(task.pane_id || '').startsWith('terminal:')) { herdrTasks.push(task); continue; }
    try {
      const status = await terminalStatusFn(task.pane_id.slice('terminal:'.length));
      const outcome = terminalOutcome(status, now - task.created_at, tasks.timeoutMs);
      if (outcome) await finish(task, outcome);
    } catch (e) { log.warn(`任务 #${task.id} 终端状态读取失败：${e.message}`); }
  }
  if (!herdrTasks.length) return result;

  const { agents } = await listAgentsFn();
  const byPane = new Map(agents.map((a) => [a.paneId, a]));
  const sessions = sessionsFn();

  for (const task of herdrTasks) {
    const agent = task.pane_id ? byPane.get(task.pane_id) ?? null : null;

    // Learn which dsh session this pane owns. Only possible while it runs.
    let sessionId = task.session_id;
    if (!sessionId && agent) {
      const resolved = await resolveSession(task, { panePidFn, sessionsFn: () => sessions });
      if (resolved.sessionId) {
        sessionId = resolved.sessionId;
        tasks.linkSession(task.id, { sessionId });
        task.session_id = sessionId;
      }
    }

    // First sighting of a live agent: remember where its completion counter
    // stands, otherwise "already idle" would read as "just finished".
    if (agent && task.baseline_seq == null) {
      tasks.setBaseline(task.id, agent.completionSeq);
      task.baseline_seq = agent.completionSeq;
    }

    let completion = { turnEnd: null, reply: '' };
    if (sessionId) {
      const got = completionFn(sessionId, { sinceMs: Number(task.created_at) || 0 });
      if (!got?.error) completion = got;
    }

    const state = decideTaskState({
      task,
      agent,
      turnEnd: completion.turnEnd,
      now,
      timeoutMs: tasks.timeoutMs,
    });
    if (state === TASK_RUNNING) continue;

    const reply = completion.reply ?? '';
    const reason = completion.turnEnd?.data?.reason?.kind ?? 'completed';
    await finish(task, { status: state, result: reply, reason });
  }

  return result;
}

export function startTaskWatch({ tasks, notify, intervalMs = 10_000 }) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await watchOnce(tasks, { notify });
    } catch (err) {
      log.warn('任务监督异常:', err?.message ?? err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  // First pass quickly: a task started before the last restart may be done.
  setTimeout(run, 2000).unref?.();
  return timer;
}
