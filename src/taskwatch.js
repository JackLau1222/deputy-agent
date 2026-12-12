import { log } from './log.js';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { listAgentsAsync, panePidAsync } from './herdr.js';
import { listSessions, readCompletion } from './dsh.js';
import {
  listAllSessions,
  listGrokSessions,
  readSessionCompletion,
  readSessionTranscript,
  findDescendantPids,
  detectSessionKind,
} from './sessions.js';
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
 * The session's turn boundary wins over process exit or herdr's completion
 * counter: it carries the actual conclusion even when the window stays open.
 */

const transcriptCache = new Map();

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
  let meta;
  try { meta = JSON.parse(read('.meta.json')); } catch { /* Optional on legacy launches. */ }
  // Read completion last: the launcher publishes it atomically before removing the pid.
  const done = read('.done.json');
  return { pid: pid > 0 ? pid : null, alive, exitCode: done ? JSON.parse(done).exitCode : undefined,
    ...(typeof meta?.agent === 'string' && meta.agent ? { agent: meta.agent } : {}),
    ...(typeof meta?.sessionId === 'string' && meta.sessionId ? { sessionId: meta.sessionId } : {}) };
}

function terminalOutcome({ exitCode, pid, alive }, age, timeoutMs) {
  if (Number.isInteger(exitCode)) return { status: TASK_DONE, reason: exitCode === 0 ? 'completed' : `exit-${exitCode}`, result: `终端窗口会话已结束（exit ${exitCode}）` };
  if (pid && !alive) return { status: TASK_GONE, reason: 'closed', result: '终端窗口已关闭' };
  if (!pid && age > 30_000) return { status: TASK_GONE, reason: 'no-pid', result: '终端启动后未检测到进程' };
  if (age > timeoutMs) return { status: TASK_TIMEOUT, reason: 'timeout', result: '终端会话跟踪超时' };
  return null;
}

function hydrate(task, tasks) {
  const meta = tasks.getMeta?.(task.id);
  if (meta?.kind) task._kind = agentKind(meta);
  if (meta?.terminalId) task._terminalId = meta.terminalId;
  if (meta?.endedAt != null) task.endedAt = meta.endedAt;
  task._startedAt = Number.isFinite(meta?.startedAt) ? meta.startedAt : Number(task.created_at) || 0;
  return task;
}

function agentKind(agent) {
  const kind = agent?.kind || agent?.agent;
  if (kind === 'dsh-tui') return 'dsh';
  return ['grok', 'claude', 'codex', 'dsh'].includes(kind) ? kind : null;
}

function realSession(s) {
  return s.sessionId && !s.synthetic && !/^(?:claude|codex)-pid-\d+$/.test(s.sessionId);
}

// Multiple Grok sessions can share a PID, and cwd-based discovery can suggest
// the same transcript for two different processes. Neither is a safe link.
function uniqueSession(task, agent, pid, sessions) {
  if (agent.synthetic || agent.identityError || !Number.isSafeInteger(pid) || pid <= 0 || (agent.pid && agent.pid !== pid)) return null;
  const matches = sessions.filter((s) => s.pid === pid && realSession(s));
  if (matches.length !== 1) return null;
  const [s] = matches;
  const kind = agentKind(s);
  if (agent.nativeId && agent.nativeId !== s.sessionId) return null;
  // Without a verified pane association, process discovery for these CLIs
  // can only suggest a transcript from cwd. That cannot authorize a link.
  if (['claude', 'codex'].includes(kind) && !s.paneId && agent.nativeId !== s.sessionId) return null;
  if (!kind || (task._kind && task._kind !== kind) ||
      (agentKind(agent) && agentKind(agent) !== kind) ||
      (s.paneId && s.paneId !== task.pane_id) ||
      (s.terminalId && task._terminalId && s.terminalId !== task._terminalId) ||
      sessions.some((other) => other.sessionId === s.sessionId && other.pid !== pid)) return null;
  return { ...s, kind };
}

async function deliver(task, tasks, notify, onBindReply = null) {
  const retry = tasks.getMeta?.(task.id)?.retry;
  if (retry?.after > Date.now()) return false;
  const state = task.status === TASK_RUNNING ? null : task.status;
  if (!state) return false;

  const artifact = statArtifact(task.artifact);
  const text = buildTaskNotice(task, {
    state,
    reason: task.reason ?? 'completed',
    reply: task.result ?? '',
    endedAt: task.endedAt ?? null,
    artifactPath: artifact ? task.artifact : null,
  });

  const chatId = task.chat_id;
  if (!chatId) {
    log.warn(`任务 #${task.id} 没有可投递的会话，跳过通知`);
    return false;
  }

  try {
    if (task.session_id && !task._kind) task._kind = detectSessionKind(task.session_id);
    const sentIds = await notify(chatId, text, task);
    if (task.session_id && sentIds && onBindReply) {
      await onBindReply(sentIds, {
        sessionId: task.session_id,
        kind: task._kind || null,
        cwd: task.cwd,
        taskId: task.id,
        name: task.name,
      });
    }
    tasks.markNotified(task.id);
    if (retry) tasks.updateMeta?.(task.id, { retry: null });
    log.info(`任务完成通知 → #${task.id} ${task.name ?? ''}（${state}）`);
    return true;
  } catch (err) {
    // Keep failed deliveries durable. The next tick is the first retry;
    // a prolonged Feishu outage backs off without losing the task result.
    const count = (retry?.count || 0) + 1;
    const delay = count === 1 ? 0 : Math.min(3_600_000, 5000 * 2 ** Math.min(count - 2, 10));
    tasks.updateMeta?.(task.id, { retry: { count, after: Date.now() + delay } });
    log.warn(`任务 #${task.id} 通知失败（第 ${count} 次），将重试：`, err?.message ?? err);
    return false;
  }
}

/**
 * One supervisor pass. Supply liveSessions (including unresolved panes) and
 * the snapshot start time as now to share discovery, or liveError on failure.
 * notify(chatId, text, task) may return message IDs; reject to retry.
 */
export async function watchOnce(tasks, deps = {}) {
  const {
    notify = async () => {},
    now = Date.now(),
    listAgentsFn = listAgentsAsync,
    panePidFn = panePidAsync,
    sessionsFn = listSessions,
    terminalStatusFn = terminalStatus,
    allSessionsFn = listAllSessions,
    grokSessionsFn = listGrokSessions,
    sessionCompletionFn = readSessionCompletion,
    sessionTranscriptFn = readSessionTranscript,
    descendantPidsFn = findDescendantPids,
    completionFn = readCompletion,
    onBindReply = null,
  } = deps;

  const result = { checked: 0, finished: [] };

  // Anything that finished while we were down still owes the user a message.
  for (const stale of tasks.unnotified()) {
    await deliver(hydrate(stale, tasks), tasks, notify, onBindReply);
  }

  const running = tasks.running();
  result.checked = running.length;
  if (!running.length) return result;

  const finish = async (task, outcome) => {
    tasks.finish(task.id, { ...outcome, kind: task._kind });
    transcriptCache.delete(task.id);
    Object.assign(task, outcome);
    result.finished.push({ id: task.id, state: outcome.status });
    await deliver(task, tasks, notify, onBindReply);
  };
  const herdrTasks = [];
  let grokSessions;
  // Codex uniqueness is evaluated relative to each task's own start time.
  const allSessionsBySince = new Map();
  const sessionsSince = async (sinceMs) => {
    if (!allSessionsBySince.has(sinceMs)) allSessionsBySince.set(sinceMs, await allSessionsFn({ sinceMs }));
    return allSessionsBySince.get(sinceMs);
  };
  for (const task of running) {
    hydrate(task, tasks);
    if (!String(task.pane_id || '').startsWith('terminal:')) { herdrTasks.push(task); continue; }
    try {
      const status = await terminalStatusFn(task.pane_id.slice('terminal:'.length));
      const created = task._startedAt;
      let sessionId = task.session_id || status.sessionId || null;
      let kind = task._kind || status.agent || null;
      if (!sessionId && status.pid && status.alive) {
        const sinceMs = Math.max(0, created - 5000);
        const pids = new Set(descendantPidsFn(status.pid));
        const earliest = (list) => list.filter((s) => realSession(s) && (!kind || s.kind === kind) &&
          pids.has(s.pid) && (s.startedAt || 0) >= sinceMs
        ).sort((a, b) => a.startedAt - b.startedAt)[0];
        let matched;
        if (!kind || kind === 'grok') matched = earliest(grokSessions ??= await grokSessionsFn());
        if (!matched && kind !== 'grok') {
          matched = earliest(await sessionsSince(sinceMs));
        }
        if (matched) {
          sessionId = matched.sessionId;
          kind ||= matched.kind;
          if (matched.transcriptFile) transcriptCache.set(task.id, matched.transcriptFile);
        }
      }
      if (sessionId && !task.session_id) {
        tasks.linkSession?.(task.id, { sessionId, kind });
        task.session_id = sessionId;
      }
      if (kind) task._kind = kind;
      const sessionOpts = () => ({ kind, cwd: task.cwd, transcriptFile: transcriptCache.get(task.id) });
      if (sessionId) {
        const completion = await sessionCompletionFn(sessionId, { ...sessionOpts(), sinceMs: created, now });
        if (completion?.transcriptFile) transcriptCache.set(task.id, completion.transcriptFile);
        if (completion?.turnEnd?.time >= created) {
          await finish(task, { status: TASK_DONE, reason: completion.turnEnd.data?.reason?.kind ?? 'completed',
            result: completion.reply ?? '', endedAt: completion.turnEnd.time ?? null });
          continue;
        }
        if (completion?.pending) continue; // Even a closed window can still have an export flushing.
      }
      const outcome = terminalOutcome(status, now - task.created_at, tasks.timeoutMs);
      if (outcome) {
        if (sessionId && (outcome.status === TASK_GONE || outcome.status === TASK_DONE)) {
          // A clean process exit is not proof that the linked turn completed.
          if (status.exitCode === 0) outcome.reason = 'exit-0';
          try {
            const salvaged = await sessionTranscriptFn(sessionId, sessionOpts());
            if (salvaged?.reply) outcome.result += `\n\n${salvaged.reply}`;
          } catch (e) { log.warn(`任务 #${task.id} 无法读取部分回复：${e.message}`); }
        }
        await finish(task, outcome);
      }
    } catch (e) { log.warn(`任务 #${task.id} 终端状态读取失败：${e.message}`); }
  }
  if (!herdrTasks.length) return result;

  // A failed listing is not an empty listing. Pinned transcripts remain
  // readable even while Herdr is down.
  let agents = deps.liveSessions;
  let liveError = deps.liveError;
  if (!agents && !liveError) {
    try {
      const listed = await listAgentsFn();
      agents = listed?.agents;
      liveError = listed?.error;
    } catch (e) { liveError = e.message; }
  }
  if (!Array.isArray(agents)) liveError ||= '无法读取 Herdr 会话';
  if (liveError) agents = [];

  let dshSessions;
  const resolveSession = async (task, agent) => {
    if (deps.liveSessions) return uniqueSession(task, agent, agent.pid, agents);
    const { pid, error } = await panePidFn(task.pane_id);
    if (error || !pid) return null;
    const kind = task._kind || agentKind(agent);
    if (!kind || kind === 'dsh') {
      dshSessions ??= (await sessionsFn()).map((s) => ({ ...s, kind: s.kind || 'dsh' }));
      if (kind || dshSessions.some((s) => s.pid === pid)) return uniqueSession(task, agent, pid, dshSessions);
    }
    const sessions = await sessionsSince(Math.max(0, task._startedAt - 5000));
    return uniqueSession(task, agent, pid, sessions);
  };

  for (const task of herdrTasks) {
    try {
      // Tasks created during discovery may be missing from this snapshot.
      const stale = task.created_at > now;
      const panes = stale ? [] : agents.filter((s) => s.paneId && s.paneId === task.pane_id &&
        (!task._terminalId || !s.terminalId || task._terminalId === s.terminalId));
      const agent = panes.length === 1 ? panes[0] : null;
      if (!task.session_id && agent) {
        const match = await resolveSession(task, agent);
        if (match) {
          task.session_id = match.sessionId;
          task._kind = match.kind;
          tasks.linkSession(task.id, { sessionId: match.sessionId, kind: match.kind, baselineSeq: task.baseline_seq });
          if (match.transcriptFile) transcriptCache.set(task.id, match.transcriptFile);
        }
      }
      const allowSequence = !deps.liveSessions && !task.session_id && !task._kind;
      if (allowSequence && task.baseline_seq == null && Number.isSafeInteger(agent?.completionSeq)) {
        tasks.setBaseline(task.id, agent.completionSeq);
        task.baseline_seq = agent.completionSeq;
      }

      let completion;
      if (task.session_id) {
        const source = agent?.sessionId && agent.sessionId !== task.session_id ? null : agent;
        task._kind ||= agentKind(source) || detectSessionKind(task.session_id) || 'dsh';
        if (source?.sessionId === task.session_id && realSession(source) &&
            agentKind(source) === task._kind && source.transcriptFile) {
          transcriptCache.set(task.id, source.transcriptFile);
        }
        completion = await sessionCompletionFn(task.session_id, {
          kind: task._kind, cwd: task.cwd, sinceMs: task._startedAt, now,
          transcriptFile: transcriptCache.get(task.id), dshCompletionFn: completionFn,
        });
        if (completion?.transcriptFile) transcriptCache.set(task.id, completion.transcriptFile);
        if (completion?.pending) continue;
      }
      const turnEnd = !completion?.error && completion?.turnEnd?.time >= task._startedAt ? completion.turnEnd : null;
      const state = decideTaskState({
        task, agent, turnEnd, allowSequence, liveError: liveError || stale || panes.length > 1,
        now, timeoutMs: tasks.timeoutMs,
      });
      if (state === TASK_RUNNING) continue;
      await finish(task, {
        status: state, result: turnEnd ? completion.reply ?? '' : '',
        reason: turnEnd?.data?.reason?.kind ?? (state === TASK_DONE ? 'completed' : state),
        endedAt: turnEnd?.time ?? null,
      });
    } catch (e) { log.warn(`任务 #${task.id} 会话状态读取失败：${e.message}`); }
  }

  return result;
}

export function startTaskWatch({ tasks, notify, onBindReply = null, intervalMs = 10_000 }) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await watchOnce(tasks, { notify, onBindReply });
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
