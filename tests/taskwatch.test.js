import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTaskRegistry, TASK_DONE, TASK_GONE } from '../src/tasks.js';
import { watchOnce, terminalStatus } from '../src/taskwatch.js';

test('[REQ-033] terminal task lifecycle consults only private markers, never herdr or dsh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-markers-'));
  const store = createStore(path.join(dir, 'test.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTaskRegistry(store, { timeoutMs: 65_000 });
  const make = (name) => tasks.create({ paneId: `terminal:${name}`, name, task: name, chatId: 'oc_1' });
  const done = make('done'), bad = make('bad'), closed = make('closed'), missing = make('missing'), live = make('live');
  fs.writeFileSync(path.join(dir, 'done.done.json'), '{"exitCode":0}');
  fs.writeFileSync(path.join(dir, 'bad.done.json'), '{"exitCode":143}');
  fs.writeFileSync(path.join(dir, 'closed.pid'), '112');
  fs.writeFileSync(path.join(dir, 'live.pid'), '113');
  const opts = { dir, kill: (pid, sig) => {
    assert.equal(sig, 0);
    if (pid === 112) throw Object.assign(Error(), { code: 'ESRCH' });
    throw Object.assign(Error(), { code: 'EPERM' });
  } };
  assert.deepEqual(terminalStatus('../escape', opts), { pid: null });
  const avoid = () => assert.fail('must not inspect herdr/dsh for terminal-only tasks');
  const tick = (age) => watchOnce(tasks, { now: live.created_at + age, listAgentsFn: avoid, panePidFn: avoid, sessionsFn: avoid,
    terminalStatusFn: (id) => terminalStatus(id, opts) });
  assert.equal((await tick(1000)).finished.length, 3);
  assert.equal(tasks.get(done.id).reason, 'completed');
  assert.equal(tasks.get(bad.id).reason, 'exit-143');
  assert.equal(tasks.get(closed.id).reason, 'closed');
  assert.equal(tasks.get(closed.id).status, TASK_GONE);
  assert.equal(tasks.get(missing.id).status, 'running');
  await tick(31_000);
  assert.equal(tasks.get(missing.id).reason, 'no-pid');
  assert.equal(tasks.get(live.id).status, 'running');
  await tick(66_000);
  assert.equal(tasks.get(live.id).status, 'timeout');
});

/**
 * The supervisor is driven with fake herdr/dsh signals: what matters is that
 * a finished task is announced exactly once, and that a task which finished
 * while the process was down still gets reported.
 */
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-taskwatch-'));
  const store = createStore(path.join(dir, 'test.db'));
  const tasks = createTaskRegistry(store);
  const sent = [];
  const notify = async (chatId, text) => {
    sent.push({ chatId, text });
  };
  return { store, tasks, sent, notify };
}

function deps(overrides = {}) {
  return {
    now: Date.now() + 5_000,
    listAgentsFn: () => ({
      agents: [{ paneId: 'w5:pV', status: 'idle', completionSeq: 5, cwd: '/home/jack/Workspace' }],
    }),
    panePidFn: () => ({ pid: 42 }),
    sessionsFn: () => [{ sessionId: 'sess-1', pid: 42, cwd: '/home/jack/Workspace' }],
    completionFn: () => ({
      turnEnd: { seq: 9, time: Date.now() + 1_000, data: { turn: 2, reason: { kind: 'completed' } } },
      reply: '周报已生成',
    }),
    ...overrides,
  };
}

/* ------------------------------ REQ-021 ------------------------------ */

test('[REQ-021] 任务跑完推送一次结论并标记已通知', async () => {
  const { tasks, sent, notify } = setup();
  const task = tasks.create({
    name: 'weekly-report',
    paneId: 'w5:pV',
    cwd: '/home/jack/Workspace',
    task: '整理周报',
    artifact: '/home/jack/Workspace/w.md',
    chatId: 'oc_1',
  });

  const result = await watchOnce(tasks, { notify, ...deps() });
  assert.equal(result.finished.length, 1);
  assert.equal(result.finished[0].state, TASK_DONE);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, 'oc_1');
  assert.match(sent[0].text, /✅ 任务 #/);
  assert.match(sent[0].text, /周报已生成/);

  // 第二轮不能再发一遍
  const again = await watchOnce(tasks, { notify, ...deps() });
  assert.equal(again.checked, 0);
  assert.equal(sent.length, 1, '同一个任务不能重复通知');

  assert.equal(tasks.get(task.id).status, TASK_DONE);
});

test('[REQ-021] 完成通知不会因为产物文件不存在而丢掉正文', async () => {
  const { tasks, sent, notify } = setup();
  tasks.create({
    name: 'x',
    paneId: 'w5:pV',
    cwd: '/tmp',
    task: 'x',
    artifact: '/definitely/not/here.md',
    chatId: 'oc_1',
  });

  await watchOnce(tasks, { notify, ...deps() });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].text, /产物/);
  assert.match(sent[0].text, /周报已生成/);
});

test('[REQ-021] pane 消失时用转录兜底，并说明是 pane 没了', async () => {
  const { tasks, sent, notify } = setup();
  tasks.create({
    name: 'gone-task',
    paneId: 'w5:pZ',
    cwd: '/home/jack/Workspace',
    task: '跑个长任务',
    chatId: 'oc_1',
  });

  await watchOnce(tasks, {
    notify,
    ...deps({
      listAgentsFn: () => ({ agents: [] }),
      completionFn: () => ({ turnEnd: null, reply: '' }),
    }),
  });

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /pane 已经不在了/);
  assert.equal(tasks.recent()[0].status, TASK_GONE);
});

test('[REQ-021] 进程重启后把上次没发出去的结果补发', async () => {
  const { tasks, sent, notify } = setup();
  const task = tasks.create({
    name: 'finished-while-down',
    paneId: 'w5:pV',
    cwd: '/home/jack/Workspace',
    task: '整理周报',
    chatId: 'oc_1',
  });
  // 模拟：状态已经写成 done，但通知还没发出去就退出了
  tasks.finish(task.id, { status: TASK_DONE, result: '上次的结论', reason: 'completed' });

  await watchOnce(tasks, { notify, ...deps() });

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /上次的结论/);
  assert.equal(tasks.unnotified().length, 0);
});

test('[REQ-021] 通过 pane 的 pid 认领会话，并且只认领一次', async () => {
  const { tasks, notify } = setup();
  const task = tasks.create({
    name: 'claim',
    paneId: 'w5:pV',
    cwd: '/home/jack/Workspace',
    task: 'x',
    chatId: 'oc_1',
  });

  let pidCalls = 0;
  await watchOnce(tasks, {
    notify,
    ...deps({
      panePidFn: () => {
        pidCalls += 1;
        return { pid: 42 };
      },
      // 永远不结束，好观察认领行为
      completionFn: () => ({ turnEnd: null, reply: '' }),
      listAgentsFn: () => ({ agents: [{ paneId: 'w5:pV', status: 'working', completionSeq: 1 }] }),
    }),
  });

  assert.equal(tasks.get(task.id).session_id, 'sess-1');
  assert.equal(pidCalls, 1);

  await watchOnce(tasks, {
    notify,
    ...deps({
      panePidFn: () => {
        pidCalls += 1;
        return { pid: 42 };
      },
      completionFn: () => ({ turnEnd: null, reply: '' }),
      listAgentsFn: () => ({ agents: [{ paneId: 'w5:pV', status: 'working', completionSeq: 1 }] }),
    }),
  });

  assert.equal(pidCalls, 1, '会话已经登记过就不再重复解析');
  assert.equal(tasks.get(task.id).status, 'running');
});
