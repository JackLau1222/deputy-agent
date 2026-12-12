import fs from 'node:fs';
import os from 'node:os';

/**
 * Background-task bookkeeping.
 *
 * A "task" is work handed to an agent that outlives the chat turn that started
 * it. The proxy is not allowed to sit and wait for it: it spawns, records the
 * task, and answers the user immediately. This module owns the record; the
 * polling loop lives in `taskwatch.js`.
 *
 * The decision of "is it finished yet" is deliberately a pure function so the
 * interesting cases (pane disappeared, agent went idle without a turn boundary,
 * task that never ends) can be tested without a live herdr.
 */
export const TASK_RUNNING = 'running';
export const TASK_DONE = 'done';
export const TASK_GONE = 'gone';
export const TASK_TIMEOUT = 'timeout';

/** A task that has not finished in this long is reported and dropped. */
export const DEFAULT_TASK_TIMEOUT_MS = Number(process.env.TASK_TIMEOUT_MS || 2 * 60 * 60_000);

export function shortenPath(p) {
  if (!p) return '';
  return p.replace(os.homedir(), '~');
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.round(ms / 60_000);
  if (min < 1) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

/**
 * Classify a tracked task.
 *
 * Order matters:
 *  1. a turn ended after we handed the task over → done (the transcript is the
 *     source of truth, and it survives the agent exiting)
 *  2. a successful listing confirms the pane is gone → gone
 *  3. running past the deadline → timeout
 *  4. herdr says "working" → running
 *  5. only for legacy tasks without a session, idle + counter advanced → done
 *
 * Rule 5 is what catches a task that finishes between two polls without a
 * usable transcript: `completion_seq` only ever moves forward.
 */
export function decideTaskState({
  task,
  agent,
  turnEnd = null,
  liveError = null,
  allowSequence = !task?.session_id && !task?._kind,
  now = Date.now(),
  timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
}) {
  const created = Number(task?._startedAt ?? task?.created_at) || 0;

  if (turnEnd && Number(turnEnd.time) >= created) return TASK_DONE;
  if (!agent && !liveError) return TASK_GONE;
  if (now - created > timeoutMs) return TASK_TIMEOUT;
  if (liveError || !allowSequence || agent.status !== 'idle') return TASK_RUNNING;

  const baseline = task?.baseline_seq;
  if (baseline != null && Number(agent.completionSeq) > Number(baseline)) return TASK_DONE;
  return TASK_RUNNING;
}

/** Last-resort summary when no conclusion is available. */
function unwrap(reply, max = 1200) {
  const text = String(reply ?? '').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Turn a finished task into the one message the user gets.
 *
 * The header answers "what happened"; the body is the agent's own conclusion,
 * so a report written in another pane still arrives intact.
 */
export function buildTaskNotice(task, { state, reason = 'completed', reply = '', artifactPath = null, endedAt = null } = {}) {
  const id = task?.id ?? '?';
  const name = task?.name || `task-${id}`;
  const dir = shortenPath(task?.cwd) || '(未知目录)';
  const startedAt = task?._startedAt ?? task?.created_at;
  const took = startedAt ? formatDuration((endedAt ?? Date.now()) - Number(startedAt)) : '';

  if (state === TASK_DONE) {
    const odd = reason !== 'completed';
    const head = reason === 'reply-unavailable' ? `⚠️ 任务 #${id} 已结束，但未能读取本轮回复正文`
      : odd ? `⚠️ 任务 #${id} 结束（${reason}）` : `✅ 任务 #${id} 完成`;
    const shortSession = task?.session_id ? `会话 ${String(task.session_id).slice(0, 8)}` : '';
    const lines = [
      `${head} · ${name}`,
      [`用时 ${took || '?'}`, `目录 ${dir}`, shortSession].filter(Boolean).join(' · '),
    ];
    if (artifactPath) lines.push(`产物 ${artifactPath}`);
    if (reply) lines.push('', String(reply).trim());
    else if (reason === 'reply-unavailable') lines.push('', `请查看原窗口或发送 /status #${id}，无需重复下发任务。`);
    else lines.push('', '（这一轮没有可见的文字回复）');
    if (shortSession) lines.push('', '↳ 直接「回复」本消息即可继续在该会话中追问');
    return lines.join('\n');
  }

  if (state === TASK_GONE) {
    return [
      String(task?.pane_id).startsWith('terminal:') ? `⚠️ 任务 #${id} 的终端会话已丢失` :
        `⚠️ 任务 #${id} 的 pane 已经不在了（${task?.pane_id ?? '?'}），没等到完成记录`,
      `目录 ${dir}`,
      '',
      reply ? unwrap(reply) : `原任务：${String(task?.task ?? '').slice(0, 200)}`,
    ].join('\n');
  }

  if (state === TASK_TIMEOUT) {
    return [
      `⏰ 任务 #${id} 已经跑了 ${took || '很久'}还没结束，先不跟了`,
      `pane ${task?.pane_id ?? '?'} · 目录 ${dir}`,
      '',
      `原任务：${String(task?.task ?? '').slice(0, 200)}`,
    ].join('\n');
  }

  return `任务 #${id} 还在跑（${took}）`;
}

/** Size/mtime of a file the task promised to produce, if it exists. */
export function statArtifact(file) {
  if (!file) return null;
  try {
    const s = fs.statSync(file);
    if (!s.isFile()) return null;
    return { path: file, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Thin CRUD wrapper over the `tasks` table so callers never touch SQL.
 */
export function createTaskRegistry(store, { timeoutMs = DEFAULT_TASK_TIMEOUT_MS } = {}) {
  const getMeta = (id) => store.getJson(`task:meta:${id}`);
  const updateMeta = (id, fields) => store.setJson(`task:meta:${id}`, { ...getMeta(id), ...fields });
  return {
    timeoutMs,
    getMeta, updateMeta,

    create({ name, paneId, tabId = null, cwd = '', task, artifact = null, chatId = null }) {
      const id = store.createTask({ name, paneId, tabId, cwd, task, artifact, chatId });
      return store.getTask(id);
    },

    get(id) {
      return store.getTask(Number(id));
    },

    running() {
      return store.runningTasks();
    },

    recent(limit = 10) {
      return store.recentTasks(limit);
    },

    unnotified() {
      return store.unnotifiedTasks();
    },

    linkSession(id, { sessionId, baselineSeq = null, kind }) {
      store.linkTaskSession(id, { sessionId, baselineSeq });
      if (kind) updateMeta(id, { kind });
    },

    setBaseline(id, baselineSeq) {
      store.setTaskBaseline(id, baselineSeq);
    },

    finish(id, { status, result = null, reason = null, kind, endedAt }) {
      // Preserve the turn's identity and timestamp for retries after a restart.
      if (kind || endedAt != null) updateMeta(id, { ...(kind && { kind }), ...(endedAt != null && { endedAt }) });
      store.finishTask(id, { status, result, reason });
    },

    markNotified(id) {
      store.markTaskNotified(id);
    },
  };
}
