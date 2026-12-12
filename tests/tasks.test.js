import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import {
  decideTaskState,
  buildTaskNotice,
  createTaskRegistry,
  statArtifact,
  shortenPath,
  formatDuration,
  TASK_RUNNING,
  TASK_DONE,
  TASK_GONE,
  TASK_TIMEOUT,
} from '../src/tasks.js';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-tasks-'));
  return createStore(path.join(dir, 'test.db'));
}

const HOME_WORKSPACE = path.join(os.homedir(), 'Workspace');

const baseTask = {
  id: 3,
  name: 'weekly-report',
  pane_id: 'w5:pV',
  cwd: HOME_WORKSPACE,
  task: '统计上周所有会话',
  created_at: 1_000_000,
  baseline_seq: 4,
  status: TASK_RUNNING,
};

/* ------------------------------ REQ-020 ------------------------------ */

test('[REQ-020] 转录里有本轮 turn/end 就算完成', () => {
  const state = decideTaskState({
    task: baseTask,
    agent: { status: 'working', completionSeq: 4 },
    turnEnd: { time: 1_000_500 },
    now: 1_000_600,
  });
  assert.equal(state, TASK_DONE, '转录比 herdr 状态更可信');
});

test('[REQ-020] 派发之前的 turn/end 不能算这一次的完成', () => {
  const state = decideTaskState({
    task: baseTask,
    agent: { status: 'working', completionSeq: 4 },
    turnEnd: { time: 999_000 },
    now: 1_000_600,
  });
  assert.equal(state, TASK_RUNNING);
});

test('[REQ-020] pane 消失就是 gone，而不是一直等', () => {
  const state = decideTaskState({ task: baseTask, agent: null, now: 1_000_600 });
  assert.equal(state, TASK_GONE);
});

test('[REQ-020] 超过时限判超时', () => {
  const state = decideTaskState({
    task: baseTask,
    agent: { status: 'working', completionSeq: 4 },
    now: 1_000_000 + 60_001,
    timeoutMs: 60_000,
  });
  assert.equal(state, TASK_TIMEOUT);
});

test('[REQ-020] completion_seq 前进且已 idle 才算完成', () => {
  const at = baseTask.created_at + 60_000;

  const first = decideTaskState({ task: baseTask, agent: { status: 'idle', completionSeq: 5 }, now: at });
  assert.equal(first, TASK_DONE);

  const same = decideTaskState({ task: baseTask, agent: { status: 'idle', completionSeq: 4 }, now: at });
  assert.equal(same, TASK_RUNNING, '计数没动就还是没跑完');

  const working = decideTaskState({ task: baseTask, agent: { status: 'working', completionSeq: 9 }, now: at });
  assert.equal(working, TASK_RUNNING, 'working 期间计数变大也不算结束');
});

test('[REQ-020] 没记基线时 idle 不能误判为完成', () => {
  const state = decideTaskState({
    task: { ...baseTask, baseline_seq: null },
    agent: { status: 'idle', completionSeq: 7 },
    now: baseTask.created_at + 60_000,
  });
  assert.equal(state, TASK_RUNNING);
});

test('[REQ-039] only unlinked idle agents may use the legacy counter fallback', () => {
  const agent = { status: 'idle', completionSeq: 5 };
  const now = baseTask.created_at + 100;
  assert.equal(decideTaskState({ task: { ...baseTask, session_id: 'pinned' }, agent, now }), TASK_RUNNING);
  assert.equal(decideTaskState({ task: baseTask, agent: { ...agent, status: 'unknown' }, now }), TASK_RUNNING);
});

test('[REQ-020] 完成通知带任务号、名字、产物与正文', () => {
  const text = buildTaskNotice(baseTask, {
    state: TASK_DONE,
    reason: 'completed',
    reply: '周报已写到 md',
    artifactPath: '/home/jack/Workspace/weekly-report.md',
  });
  assert.match(text, /✅ 任务 #3 完成/);
  assert.match(text, /weekly-report/);
  assert.match(text, /产物 \/home\/jack\/Workspace\/weekly-report\.md/);
  assert.match(text, /周报已写到 md/);
  assert.match(text, /~\/Workspace/, '目录按家目录缩写');
});

test('[REQ-020] 非正常结束要标出原因', () => {
  const text = buildTaskNotice(baseTask, { state: TASK_DONE, reason: 'interrupted', reply: 'x' });
  assert.match(text, /⚠️/);
  assert.match(text, /interrupted/);
});

test('[REQ-020] pane 消失/超时的通知给出原始任务而不是空白', () => {
  const gone = buildTaskNotice(baseTask, { state: TASK_GONE });
  assert.match(gone, /pane 已经不在了/);
  assert.match(gone, /w5:pV/);
  assert.match(gone, /统计上周所有会话/);

  const timeout = buildTaskNotice(baseTask, { state: TASK_TIMEOUT });
  assert.match(timeout, /还没结束/);
  assert.match(timeout, /统计上周所有会话/);
});

test('[REQ-020] 产物不存在时返回 null 而不是抛错', () => {
  assert.equal(statArtifact('/nonexistent/nope.md'), null);
  assert.equal(statArtifact(''), null);
});

test('[REQ-020] 任务登记表能落库、按状态查询并标记已通知', () => {
  const store = tempStore();
  const tasks = createTaskRegistry(store);

  const t = tasks.create({
    name: 'weekly-report',
    paneId: 'w5:pV',
    tabId: 'w5:tS',
    cwd: '/home/jack/Workspace',
    task: '整理周报',
    artifact: '/home/jack/Workspace/w.md',
    chatId: 'oc_1',
  });

  assert.equal(t.status, TASK_RUNNING);
  assert.equal(tasks.running().length, 1);
  assert.equal(tasks.get(t.id).pane_id, 'w5:pV');

  tasks.finish(t.id, { status: TASK_DONE, result: '写完了', reason: 'completed' });
  assert.equal(tasks.running().length, 0);

  const pending = tasks.unnotified();
  assert.equal(pending.length, 1, '完成但没通知的要排队补发');
  assert.equal(pending[0].result, '写完了');
  assert.equal(pending[0].reason, 'completed');

  tasks.markNotified(t.id);
  assert.equal(tasks.unnotified().length, 0, '通知过就不能重复发');
  store.close();
});

test('[REQ-020] 路径与时长格式化', () => {
  assert.equal(shortenPath(path.join(os.homedir(), 'Workspace')), '~/Workspace');
  assert.equal(formatDuration(500), '1 秒');
  assert.equal(formatDuration(5 * 60_000), '5 分钟');
  assert.equal(formatDuration(90 * 60_000), '1 小时 30 分');
});
