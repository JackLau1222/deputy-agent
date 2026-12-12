import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTaskRegistry, TASK_DONE, TASK_GONE } from '../src/tasks.js';
import { watchOnce, terminalStatus } from '../src/taskwatch.js';

test('[REQ-033] terminal task lifecycle falls back to private markers without a session', async (t) => {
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
  fs.writeFileSync(path.join(dir, 'live.meta.json'), '{');
  const opts = { dir, kill: (pid, sig) => {
    assert.equal(sig, 0);
    if (pid === 112) throw Object.assign(Error(), { code: 'ESRCH' });
    throw Object.assign(Error(), { code: 'EPERM' });
  } };
  assert.deepEqual(terminalStatus('../escape', opts), { pid: null });
  const avoid = () => assert.fail('must not inspect herdr/dsh for terminal-only tasks');
  const tick = (age) => watchOnce(tasks, { now: live.created_at + age, listAgentsFn: avoid, panePidFn: avoid, sessionsFn: avoid,
    descendantPidsFn: () => [113], grokSessionsFn: () => [], allSessionsFn: () => [],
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
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-taskwatch-'));
  const store = createStore(path.join(dir, 'test.db'));
  t?.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const tasks = createTaskRegistry(store);
  const sent = [];
  const notify = async (chatId, text) => {
    sent.push({ chatId, text });
  };
  return { store, tasks, sent, notify };
}

function trackedTerminal(t) {
  const { tasks, sent, notify } = setup(t);
  const task = tasks.create({ paneId: 'terminal:window', name: 'window', cwd: '/repo', task: 'report', chatId: 'chat' });
  const unexpected = () => { throw Error('unexpected session lookup'); };
  const tick = (overrides) => watchOnce(tasks, {
    now: task.created_at + 70_000, notify, terminalStatusFn: () => ({ pid: 89317, alive: true }),
    descendantPidsFn: unexpected, grokSessionsFn: unexpected, allSessionsFn: unexpected, listAgentsFn: unexpected,
    sessionCompletionFn: unexpected, sessionTranscriptFn: unexpected, ...overrides,
  });
  return { tasks, sent, task, tick };
}

test('[REQ-033] a live terminal delivers the real conclusion once, using the turn end time rather than discovery time', async (t) => {
  const { tasks, sent, task, tick } = trackedTerminal(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'window.pid'), '11');
  fs.writeFileSync(path.join(dir, 'window.meta.json'), JSON.stringify({ agent: 'claude', sessionId: 'c1' }));
  const every = { terminalStatusFn: (id) => terminalStatus(id, { dir, kill: () => {} }),
    sessionCompletionFn: (id, opts) => {
      assert.equal(id, 'c1'); assert.equal(opts.kind, 'claude'); assert.equal(opts.sinceMs, task.created_at);
      return { turnEnd: { time: task.created_at + 3000 }, reply: '测试通过' };
    } };
  await tick(every); await tick(every);
  const row = tasks.get(task.id);
  assert.equal(row.session_id, 'c1'); assert.equal(row.result, '测试通过'); assert.equal(row.status, 'done');
  assert.equal(row.reason, 'completed'); assert.ok(row.notified_at); assert.equal(sent.length, 1);
  assert.match(sent[0].text, /用时 3 秒[\s\S]+测试通过/);
});

test('[REQ-033] legacy wrapper links the earliest eligible real Grok child session and delivers its conclusion', async (t) => {
  const { tasks, sent, task, tick } = trackedTerminal(t);
  const id = '5ed4c32b-1cdd-42cc-b145-9526bc1e5daa';
  const session = (sessionId, age, more) => ({ sessionId, startedAt: task.created_at + age, pid: 89321, kind: 'grok', ...more });
  let scanned = 0, expensiveLookups = 0;
  const every = {
    descendantPidsFn: (pid) => { assert.equal(pid, 89317); scanned++; return [pid, 89321]; },
    grokSessionsFn: () => [session('newer', 12_000), session('stale', -5001), session('synth', -5000, { synthetic: true }),
      session('other', -4999, { pid: 333 }), session(id, -4000)],
    allSessionsFn: () => { expensiveLookups++; return []; },
    sessionCompletionFn: (sessionId) => {
      assert.equal(sessionId, id); return { turnEnd: { time: task.created_at + 40_000 }, reply: '## 推荐做法\n\n结论' };
    },
  };
  await tick(every); await tick(every);
  const row = tasks.get(task.id);
  assert.equal(scanned, 1); assert.equal(expensiveLookups, 0);
  assert.equal(row.session_id, id); assert.equal(row.status, 'done'); assert.match(row.result, /推荐做法/);
  assert.equal(sent.length, 1); assert.match(sent[0].text, /推荐做法/);
});

test('[REQ-033] pending Grok export keeps a closed window task running until the next tick', async (t) => {
  const { tasks, sent, task, tick } = trackedTerminal(t);
  const terminalStatusFn = () => ({ pid: null, exitCode: 129, agent: 'grok', sessionId: 'g1' });
  await tick({ terminalStatusFn, sessionCompletionFn: () => ({ pending: true, turnEnd: null, reply: '' }) });
  assert.equal(sent.length, 0); assert.equal(tasks.get(task.id).status, 'running');
  await tick({ terminalStatusFn, sessionCompletionFn: () => ({ turnEnd: { time: task.created_at }, reply: 'final' }) });
  assert.equal(tasks.get(task.id).result, 'final'); assert.equal(tasks.get(task.id).reason, 'completed'); assert.equal(sent.length, 1);
});

test('[REQ-033] mid-turn loss or exit salvages the cached transcript without claiming completion', async (t) => {
  for (const [status, reason, state] of [[{ exitCode: 129 }, 'exit-129', 'done'], [{ pid: 33, alive: false }, 'closed', 'gone'],
    [{ exitCode: 0 }, 'exit-0', 'done']]) {
    const { tasks, sent, task, tick } = trackedTerminal(t);
    const file = '/fake/rollout.jsonl';
    await tick({ terminalStatusFn: () => ({ pid: 33, alive: true, agent: 'codex' }), descendantPidsFn: () => [33, 42],
      allSessionsFn: ({ sinceMs }) => {
        assert.equal(sinceMs, task.created_at - 5000);
        return [{ sessionId: 'cx', kind: 'codex', pid: 42, startedAt: task.created_at, transcriptFile: file }];
      },
      sessionCompletionFn: (_, opts) => {
        assert.equal(opts.transcriptFile, file); return { turnEnd: null, transcriptFile: `${file}.cached` };
      } });
    await tick({ terminalStatusFn: () => status, sessionCompletionFn: () => ({ turnEnd: null }),
      sessionTranscriptFn: (id, opts) => {
        assert.equal(id, 'cx'); assert.equal(opts.transcriptFile, `${file}.cached`); return { reply: '部分结果' };
      } });
    const row = tasks.get(task.id);
    assert.equal(row.status, state); assert.equal(row.reason, reason); assert.match(row.result, /\n\n部分结果$/);
    assert.equal(sent.length, 1); assert.match(sent[0].text, /⚠️[\s\S]+部分结果/);
  }
});

test('[REQ-033] synthetic PID references are never linked or polled for completion', async (t) => {
  const { tasks, sent, task, tick } = trackedTerminal(t);
  let polls = 0, searches = 0;
  await tick({ descendantPidsFn: () => [89317, 89321], grokSessionsFn: () => [], allSessionsFn: () => {
    searches++;
    return [{ sessionId: 'not-real', synthetic: true }, { sessionId: 'codex-pid-89321' }]
      .map((s) => ({ ...s, kind: 'codex', startedAt: task.created_at, pid: 89321 }));
  }, sessionCompletionFn: () => { polls++; } });
  assert.equal(searches, 1); assert.equal(polls, 0); assert.equal(sent.length, 0); assert.equal(tasks.get(task.id).session_id, null);
});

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

function herdrTask(t, kind, sessionId = null) {
  const ctx = setup(t);
  const task = ctx.tasks.create({ name: 'review', paneId: 'p1', cwd: '/repo', task: 'review this', chatId: 'chat' });
  const startedAt = task.created_at - 3000;
  ctx.store.setJson(`task:meta:${task.id}`, { kind, startedAt, terminalId: 'term1' });
  if (sessionId) ctx.tasks.linkSession(task.id, { sessionId });
  const live = { paneId: 'p1', terminalId: 'term1', kind, pid: 42, sessionId, status: 'working', cwd: '/repo' };
  const tick = (opts) => watchOnce(ctx.tasks, {
    liveSessions: [live], now: task.created_at + 1000, notify: ctx.notify,
    listAgentsFn: () => assert.fail('already listed'), panePidFn: () => assert.fail('already inspected'),
    sessionsFn: () => assert.fail('already discovered'), allSessionsFn: () => assert.fail('already discovered'),
    ...opts,
  });
  return { ...ctx, task, startedAt, live, tick };
}

test('[REQ-039] pinned Herdr tasks deliver the dispatched turn even if it ended before task insertion', async (t) => {
  for (const kind of ['grok', 'claude', 'codex', 'dsh']) {
    const { tasks, task, startedAt, sent, live, tick } = herdrTask(t, kind, 'pinned');
    const read = (id, opts) => {
      assert.equal(id, 'pinned');
      assert.equal(opts.sinceMs, startedAt);
      if (kind !== 'dsh') assert.equal(opts.kind, kind);
      return { turnEnd: { time: startedAt + 2000 }, reply: `${kind} result` };
    };
    const opts = {
      liveSessions: [{ ...live, sessionId: 'replacement', kind: 'dsh', transcriptFile: '/other' }],
      sessionCompletionFn: kind === 'dsh' ? undefined : (id, args) => {
        assert.equal(args.transcriptFile, undefined);
        return read(id, args);
      },
      completionFn: kind === 'dsh' ? read : () => assert.fail('not dsh'),
    };
    await tick(opts); await tick(opts);
    assert.equal(tasks.get(task.id).result, `${kind} result`);
    assert.equal(tasks.get(task.id).session_id, 'pinned');
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /用时 2 秒/);
  }
});

test('[REQ-039] live PID linking rejects ambiguous, synthetic and mismatched identities before persisting a unique match', async (t) => {
  const { tasks, task, live, tick, startedAt } = herdrTask(t, 'codex');
  const real = { ...live, sessionId: 'cx', transcriptFile: '/cx' };
  let reads = 0;
  const read = (id, opts) => {
    reads++;
    assert.equal(id, 'cx');
    assert.equal(opts.transcriptFile, '/cx');
    return { turnEnd: { time: startedAt }, reply: 'ok' };
  };
  for (const liveSessions of [
    [real, { ...real, sessionId: 'other' }],
    [real, { ...real, sessionId: 'other', paneId: null }],
    [real, { ...real, pid: 88, paneId: 'p2' }],
    [{ ...real, synthetic: true }], [{ ...real, sessionId: 'codex-pid-42' }],
    [{ ...real, pid: null }], [{ ...real, kind: 'claude' }],
    [{ ...real, terminalId: 'other' }, { ...live, synthetic: true }],
  ]) {
    await tick({ liveSessions, sessionCompletionFn: read });
    assert.equal(tasks.get(task.id).session_id, null);
    assert.equal(tasks.get(task.id).status, 'running');
  }
  assert.equal(reads, 0);
  await tick({ liveSessions: [real], sessionCompletionFn: read });
  assert.equal(tasks.get(task.id).session_id, 'cx');
  assert.equal(tasks.get(task.id).result, 'ok');
});

test('[REQ-039] unresolved live sessions cannot finish on an idle transition while identity is still pending', async (t) => {
  const { tasks, task, live, tick } = herdrTask(t, 'codex');
  const placeholder = { ...live, synthetic: true, sessionId: 'codex-pid-42' };
  await tick({ liveSessions: [{ ...placeholder, completionSeq: 1 }] });
  await tick({ liveSessions: [{ ...placeholder, status: 'idle', completionSeq: 2 }] });
  assert.equal(tasks.get(task.id).status, 'running');
  assert.equal(tasks.get(task.id).session_id, null);
});

test('[REQ-039] a pinned Codex rollout ignores old turns and reads the new conclusion from the matching live session', async (t) => {
  const { tasks, task, startedAt, live, tick } = herdrTask(t, 'codex', 'cx');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-herdr-codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcriptFile = path.join(dir, 'rollout-test-cx.jsonl');
  const opts = { liveSessions: [{ ...live, transcriptFile }] };
  const complete = (time, text) => fs.appendFileSync(transcriptFile, JSON.stringify({
    type: 'event_msg', timestamp: new Date(time).toISOString(),
    payload: { type: 'task_complete', last_agent_message: text },
  }) + '\n');
  complete(startedAt - 1, 'previous');
  await tick(opts);
  assert.equal(tasks.get(task.id).status, 'running');
  complete(startedAt + 1, 'new answer');
  await tick(opts);
  assert.equal(tasks.get(task.id).result, 'new answer');
});

test('[REQ-039] a sequence advance, stale turn or pending export cannot finish a tracked session', async (t) => {
  const { tasks, task, live, tick, startedAt, sent } = herdrTask(t, 'grok', 'g');
  await tick({ liveSessions: [{ ...live, completionSeq: 1 }], sessionCompletionFn: () => ({}) });
  await tick({ liveSessions: [{ ...live, status: 'idle', completionSeq: 2 }],
    sessionCompletionFn: () => ({ turnEnd: { time: startedAt - 1 }, reply: 'old' }) });
  await tick({ liveSessions: [], sessionCompletionFn: () => ({ pending: true }) });
  assert.equal(sent.length, 0);
  assert.equal(tasks.get(task.id).status, 'running');
  await tick({ liveSessions: [], sessionCompletionFn: () => ({ turnEnd: { time: startedAt }, reply: 'final' }) });
  assert.equal(tasks.get(task.id).result, 'final');
});

test('[REQ-039] failed or outdated snapshots never imply gone; a pinned transcript still works during an outage', async (t) => {
  const { tasks, task, tick, startedAt, sent } = herdrTask(t, 'claude', 'c');
  const empty = { sessionCompletionFn: () => ({}) };
  await tick({ ...empty, now: task.created_at - 1, liveSessions: [] });
  await tick({ ...empty, liveSessions: [], liveError: 'fetch failed' });
  await watchOnce(tasks, { ...empty, listAgentsFn: () => ({ agents: [], error: 'unreachable' }) });
  await watchOnce(tasks, { ...empty, listAgentsFn: async () => { throw Error('timeout'); } });
  assert.equal(tasks.get(task.id).status, 'running');
  await tick({ liveSessions: [], liveError: 'fetch failed',
    sessionCompletionFn: () => ({ turnEnd: { time: startedAt }, reply: 'local result' }) });
  assert.equal(tasks.get(task.id).result, 'local result');
  assert.equal(sent.length, 1);
});

test('[REQ-039] fallback discovery links a real CLI by pane PID once and retries delivery with the same task binding', async (t) => {
  const { tasks, task, startedAt, store } = herdrTask(t, 'claude');
  let listings = 0, probes = 0;
  const notifications = [], bindings = [];
  const opts = {
    listAgentsFn: () => { listings++; return { agents: [{ paneId: 'p1', agent: 'claude', nativeId: 'c' }] }; },
    panePidFn: () => { probes++; return { pid: 42 }; }, sessionsFn: () => [],
    allSessionsFn: () => [{ kind: 'claude', sessionId: 'c', pid: 42, startedAt }],
    sessionCompletionFn: () => ({ turnEnd: { time: startedAt + 100 }, reply: 'done' }),
    notify: async (chatId, text, row) => {
      notifications.push({ chatId, text, row });
      if (notifications.length === 1) throw Error('retry');
      return ['m1'];
    },
    onBindReply: (ids, target) => bindings.push({ ids, target }),
  };
  await watchOnce(tasks, opts);
  assert.equal(tasks.unnotified().length, 1);
  await watchOnce(createTaskRegistry(store), opts);
  assert.equal(listings, 1);
  assert.equal(probes, 1);
  assert.equal(notifications.length, 2);
  for (const { row, chatId } of notifications) {
    assert.equal(chatId, 'chat');
    assert.equal(row.id, task.id);
    assert.equal(row._kind, 'claude');
    assert.equal(row.session_id, 'c');
    assert.equal(row.endedAt, startedAt + 100);
    assert.equal(row.result, 'done');
  }
  assert.deepEqual(bindings, [{ ids: ['m1'], target: { sessionId: 'c', kind: 'claude', cwd: '/repo', taskId: task.id, name: 'review' } }]);
  assert.equal(tasks.unnotified().length, 0);
});

test('[REQ-047] a synthetic Herdr pane and a cwd-only Codex process with the same PID cannot claim a task', async t => {
  const { tasks, task, live, tick } = herdrTask(t, 'codex');
  const guess = { kind: 'codex', pid: live.pid, sessionId: 'guessed', cwd: live.cwd };
  await tick({ liveSessions: [{ ...live, synthetic: true, sessionId: 'herdr:p1' }, guess],
    sessionCompletionFn: () => ({}) });
  assert.equal(tasks.get(task.id).session_id, null);
  await watchOnce(tasks, {
    listAgentsFn: () => ({ agents: [{ paneId: 'p1', agent: 'codex' }] }),
    panePidFn: () => ({ pid: live.pid }), allSessionsFn: () => [guess], sessionCompletionFn: () => ({}),
  });
  assert.equal(tasks.get(task.id).session_id, null);
});
