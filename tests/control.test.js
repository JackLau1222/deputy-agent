import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';
import { createTaskRegistry } from '../src/tasks.js';
import { createControl, canControl } from '../src/control.js';
import { bindMessageSession, resolveReplySession } from '../src/reply-routing.js';
import { createCommandRouter } from '../src/commands.js';
import { runTool } from '../src/tools.js';

const dm = { chatId: 'chatA', chatType: 'p2p', openId: 'owner' };
const a = { kind: 'grok', name: 'thunderbird', sessionId: 'aaaaaaaa-1', pid: 10,
  paneId: 'w1:p1', terminalId: 'term1', cwd: '/work', status: 'idle' };
const b = { ...a, name: 'other', sessionId: 'bbbbbbbb-2', pid: 11, paneId: 'w1:p2', terminalId: 'term2' };

function setup(t) {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const tasks = createTaskRegistry(store);
  const events = [], calls = [], sent = [];
  const f = { store, tasks, events, calls, sent, sessions: [a, b], time: Date.now() };
  const deliver = async (chatId, text) => {
    if (f.fail) throw Error('temporary');
    sent.push({ chatId, text });
    return [`m${sent.length}`];
  };
  f.start = () => createControl({
    store, tasks, deliver, now: () => f.time, authorized: (msg) => msg.openId === dm.openId && msg.chatType === 'p2p',
    discover: async () => ({ sessions: f.sessions, error: f.error }),
    submit: async (s, text) => { calls.push([s.sessionId, text]); return { ok: true, mode: 'inject' }; },
    read: (sessionId, { sinceMs }) => events.find(e => e.sessionId === sessionId && e.turnEnd.time >= sinceMs) || {},
    summarize: () => ({ lastAssistantText: 'current progress' }),
  });
  f.control = f.start();
  f.router = createCommandRouter({ store, tasks, control: f.control, sendText: deliver });
  f.end = (s, reply) => events.push({ sessionId: s.sessionId, turnEnd: { time: ++f.time }, reply });
  return f;
}

test('[REQ-042] control is private and requires an explicit admin or a locally pinned chat', () => {
  assert.equal(canControl(dm, { adminOpenIds: [] }, ''), false);
  assert.equal(canControl(dm, { adminOpenIds: [] }, dm.chatId), true);
  assert.equal(canControl({ ...dm, chatType: 'group' }, { adminOpenIds: ['owner'] }, dm.chatId), false);
  assert.equal(canControl(dm, { adminOpenIds: ['other'] }, dm.chatId), false);
  assert.equal(canControl(dm, { adminOpenIds: ['owner'] }, ''), true);
});

test('[REQ-042] quoted review stays with A across restart and rebinding, never falls through on offline or wrong chat', async t => {
  const f = setup(t);
  bindMessageSession(f.store, ['original'], { ...a, chatId: dm.chatId });
  bindMessageSession(f.store, ['other'], { ...b, chatId: dm.chatId });
  const msg = { ...dm, parentId: 'original', rootId: 'other' };
  assert.equal(await f.control.route(msg, 'review\nline 2'), true);
  assert.deepEqual(f.calls, [[a.sessionId, 'review\nline 2']]);
  assert.equal(resolveReplySession(f.store, { ...dm, parentId: 'm1' }).sessionId, a.sessionId);
  f.end(a, 'fixed');
  await f.start().tick();
  assert.match(f.sent.at(-1).text, /fixed/);
  f.sessions = [b];
  assert.equal(await f.control.route({ ...dm, parentId: 'm2' }, 'continue'), true);
  assert.match(f.sent.at(-1).text, /离线|不在线|未找到/);
  f.sessions = [a, b];
  await f.control.route({ ...msg, chatId: 'wrong' }, 'repeat');
  await f.control.route({ ...msg, openId: 'wrong' }, 'repeat');
  assert.equal(f.calls.length, 1);
});

test('[REQ-042] /send #task, natural language and direct sends share one serial queue; never replay into reused panes', async t => {
  const f = setup(t);
  const task = f.tasks.create({ name: a.name, cwd: a.cwd, paneId: a.paneId, task: 'x', chatId: dm.chatId });
  f.tasks.linkSession(task.id, { sessionId: a.sessionId });
  f.tasks.finish(task.id, { status: 'done' });
  f.tasks.markNotified(task.id);
  await f.router.dispatch(dm, `/send #${task.id} first\nreview`);
  await f.control.route(dm, 'Tell the Thunderbird agent to add tests');
  assert.deepEqual(f.calls, [[a.sessionId, 'first\nreview']]);
  assert.match(f.sent.at(-1).text, /排队/);
  f.end(a, 'finished');
  await f.start().tick();
  assert.deepEqual(f.calls[1], [a.sessionId, 'add tests']);
  await f.control.send(a, 'third', dm);
  f.sessions = [{ ...a, terminalId: 'different' }, b];
  f.end(a, 'second');
  await f.control.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.tasks.get(task.id).session_id, a.sessionId);
});

test('[REQ-042] task-only receipts resolve late session IDs and never fall through to chat', async t => {
  const f = setup(t);
  const task = f.tasks.create({ name: a.name, cwd: a.cwd, paneId: a.paneId, task: 'x', chatId: dm.chatId });
  bindMessageSession(f.store, ['receipt'], { taskId: task.id, chatId: dm.chatId });
  const msg = { ...dm, parentId: 'receipt' };
  assert.equal(await f.control.route(msg, 'hi'), true);
  assert.equal(f.calls.length, 0);
  f.tasks.linkSession(task.id, { sessionId: a.sessionId });
  f.tasks.finish(task.id, { status: 'done' });
  await f.control.route(msg, 'hi');
  assert.deepEqual(f.calls, [[a.sessionId, 'hi']]);
});

test('[REQ-043] watch all includes future panes, honors exclusions, retries failed delivery and binds only the subscriber', async t => {
  const f = setup(t);
  f.sessions = [a];
  await f.router.dispatch(dm, '/watch all');
  await f.router.dispatch(dm, '/unwatch thunderbird');
  f.sessions = [a, b];
  f.end(a, 'ignored');
  f.end(b, 'work result');
  f.fail = true;
  await f.control.tick();
  f.fail = false;
  await f.start().tick();
  await f.control.tick();
  const reports = f.sent.filter(m => /work result|ignored/.test(m.text));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].chatId, dm.chatId);
  assert.match(reports[0].text, /work result/);
  assert.equal(resolveReplySession(f.store, { ...dm, parentId: `m${f.sent.length}` }).sessionId, b.sessionId);
});

test('[REQ-043] progress is rate limited and blocking, recovery, offline transitions do not fake a completion', async t => {
  const f = setup(t);
  await f.control.watch(dm, a);
  for (const status of ['working', 'working', 'blocked', 'blocked', 'idle']) {
    f.sessions = [{ ...a, status }];
    f.time += 1000;
    await f.control.tick();
  }
  assert.equal(f.sent.filter(m => /进行中|工作中/.test(m.text)).length, 1);
  assert.doesNotMatch(f.sent[0].text, /current progress/, 'do not report a previous assistant answer as live progress');
  assert.equal(f.sent.filter(m => /等待输入|需要处理/.test(m.text)).length, 1);
  assert.ok(!f.sent.some(m => /已完成/.test(m.text)));
  f.error = 'manager disconnected';
  f.sessions = [];
  await f.control.tick();
  assert.ok(!f.sent.some(m => /已离线/.test(m.text)));
  f.error = null;
  f.time += 60000;
  await f.control.tick();
  f.time += 60000;
  await f.control.tick();
  assert.equal(f.sent.filter(m => /已离线/.test(m.text)).length, 1);
});

test('[REQ-043] /new, watch all and task tracking notify once, then a quoted review reaches the same window', async t => {
  const f = setup(t);
  await f.router.dispatch(dm, '/watch all');
  const task = f.tasks.create({ name: a.name, paneId: a.paneId, cwd: a.cwd, task: 'work', chatId: dm.chatId });
  f.tasks.linkSession(task.id, { sessionId: a.sessionId });
  f.control.register({ ...a, taskId: task.id, agent: a.kind, ok: true, startedAt: f.time }, dm);
  f.time = Date.now() + 100;
  f.end(a, 'first conclusion');
  await f.control.tick();
  await f.start().tick();
  assert.equal(f.tasks.get(task.id).status, 'done');
  assert.equal(f.sent.filter(m => m.text.includes('first conclusion')).length, 1);
  await f.control.route({ ...dm, parentId: 'm2' }, 'review');
  assert.deepEqual(f.calls, [[a.sessionId, 'review']]);
  f.end(a, 'second conclusion');
  await f.control.tick();
  assert.equal(f.sent.filter(m => m.text.includes('second conclusion')).length, 1);
});

test('[REQ-042] proxy tool and slash command both use the verified live target', async t => {
  const f = setup(t);
  const ctx = { ...dm, control: f.control, bypassApproval: ['agent_send'] };
  const input = { session: a.name, instruction: 'tool instruction' };
  const result = await runTool('agent_send', input, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, a.sessionId);
  assert.deepEqual(f.calls, [[a.sessionId, input.instruction]]);
  const changed = await runTool('agent_send', { ...input, session: a.sessionId,
    _target: { ...a, terminalId: 'previous' } }, ctx);
  assert.equal(changed.ok, false);
  assert.equal(f.calls.length, 1);
});

test('[REQ-043] unwatch never strands a pending prompt or a queued review', async t => {
  const f = setup(t);
  await f.control.send(a, 'first', dm);
  await f.control.send(a, 'next', dm);
  await f.router.dispatch(dm, '/unwatch all');
  f.end(a, 'complete');
  await f.start().tick();
  assert.deepEqual(f.calls, [[a.sessionId, 'first'], [a.sessionId, 'next']]);
});

test('[REQ-042] scheduled work survives restart, stays in A, suppresses routine output and binds changes', async t => {
  const f = setup(t);
  await f.router.dispatch(dm, '/schedule add --target thunderbird --name poll --every 1m check inbox');
  const daemon = f.start();
  f.time += 60000;
  await daemon.tick();
  assert.deepEqual(f.calls, [[a.sessionId, 'check inbox']]);
  f.end(a, 'NO_CHANGE');
  await daemon.tick();
  assert.equal(f.sent.length, 1);
  f.time += 60000;
  await daemon.tick();
  f.end(a, 'new mail');
  await daemon.tick();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /new mail/);
  await daemon.route({ ...dm, parentId: 'm2' }, 'check sender');
  assert.deepEqual(f.calls[2], [a.sessionId, 'check sender']);
});

test('[REQ-042] reopening by name never redirects offline reviews into another session with the same cwd', async t => {
  const f = setup(t);
  await f.router.dispatch(dm, '/name w1:p1 mail');
  await f.router.dispatch(dm, '/watch mail');
  f.sessions = [{ ...b, cwd: '/work/mail' }];
  await f.router.dispatch(dm, '/send mail use the original');
  assert.equal(f.calls.length, 0);
  assert.match(f.sent.at(-1).text, /离线|不在线/);
  await f.router.dispatch(dm, '/history mail');
  assert.match(f.sent.at(-1).text, /aaaaaaaa/);
});

test('[REQ-043] initial delivery failure followed by another turn retains both conclusions in order', async t => {
  const f = setup(t);
  await f.control.watch(dm, a);
  f.end(a, 'original result');
  f.fail = true;
  await f.control.tick();
  f.events.length = 0;
  f.end(a, 'later result');
  f.fail = false;
  const daemon = f.start();
  await daemon.tick();
  await daemon.tick();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[0].text, /original result/);
  assert.match(f.sent[1].text, /later result/);
});

test('[REQ-042] ambiguous review and explicitly targeting an offline alias cannot fall through to a new worker', async t => {
  const f = setup(t);
  await f.control.notify(dm.chatId, 'A', a);
  await f.control.notify(dm.chatId, 'B', b);
  assert.equal(await f.control.route(dm, 'Looks good. Implement the second solution and add regression tests.'), true);
  assert.match(f.sent.at(-1).text, /确认/);
  assert.deepEqual(f.calls, []);
});

test('[REQ-042] quoting the main chat never infers a worker, but unknown quotes fail closed', async t => {
  const f = setup(t);
  await f.control.notify(dm.chatId, 'worker', a);
  f.control.bindChat(dm, ['normal']);
  assert.equal(await f.control.route({ ...dm, parentId: 'normal' }, 'continue'), false);
  assert.equal(await f.control.route({ ...dm, parentId: 'missing' }, 'continue'), true);
  assert.deepEqual(f.calls, []);
});

test('[REQ-043] first turn with a late native ID never duplicates a watch-all completion', async t => {
  const f = setup(t);
  await f.router.dispatch(dm, '/watch all');
  const task = f.tasks.create({ name: a.name, paneId: a.paneId, cwd: a.cwd, task: 'work', chatId: dm.chatId });
  f.time = Date.now() + 100;
  f.end(a, 'late link result');
  await f.control.tick();
  await f.control.tick();
  assert.equal(f.tasks.get(task.id).session_id, a.sessionId);
  assert.equal(f.sent.filter(m => m.text.includes('late link result')).length, 1);
});

test('[REQ-043] other verified Herdr CLIs require a fresh completion sequence, not just idle', async t => {
  const f = setup(t);
  const worker = { ...a, kind: 'other-cli', completionSeq: 8 };
  f.sessions = [worker];
  await f.control.send(worker, 'review', dm);
  await f.control.tick();
  assert.equal(f.sent.length, 0);
  f.sessions = [{ ...worker, status: 'done', completionSeq: 9 }];
  f.time += 5000;
  await f.control.tick();
  await f.control.tick();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /Herdr.*转录/);
  await f.control.send(worker, 'next', dm);
  assert.equal(f.calls.length, 2);
});

test('[REQ-042] an uncertain submission holds later work until the original turn is observed', async t => {
  const f = setup(t);
  const unreliable = createControl({
    store: f.store, tasks: f.tasks, authorized: () => true, now: () => f.time,
    discover: async () => ({ sessions: f.sessions }),
    submit: async () => ({ ok: false, error: 'timeout', uncertain: true }),
  });
  assert.equal((await unreliable.send(a, 'first', dm)).ok, false);
  assert.equal((await f.control.send(a, 'second', dm)).queued, true);
  await f.control.tick();
  assert.equal(f.calls.length, 0);
  f.end(a, 'confirmed');
  await f.control.tick();
  assert.deepEqual(f.calls, [[a.sessionId, 'second']]);
});

test('[REQ-044] explicit recovery refuses a working TUI and clears a stale idle turn without replay', async t => {
  const f = setup(t);
  await f.control.send(a, 'uncertain', dm);
  await f.control.send(a, 'cancel this', dm);
  f.sessions = [{ ...a, status: 'working' }];
  await f.router.dispatch(dm, '/recover thunderbird --confirm');
  assert.match(f.sent.at(-1).text, /未空闲/);
  f.sessions = [a];
  await f.router.dispatch(dm, '/recover thunderbird --confirm');
  assert.match(f.sent.at(-1).text, /取消 1/);
  await f.start().send(a, 'fresh', dm);
  assert.deepEqual(f.calls, [[a.sessionId, 'uncertain'], [a.sessionId, 'fresh']]);
});

test('[REQ-044] an older manual completion cannot end a newly claimed timer', async t => {
  const f = setup(t);
  await f.control.watch(dm, a);
  await f.router.dispatch(dm, '/schedule add --target thunderbird --name poll --every 1m check');
  f.end(a, 'old');
  f.time += 60000;
  await f.control.schedules.tick();
  await f.control.tick();
  assert.equal(f.control.schedules.list(dm.chatId)[0].running, true);
  f.end(a, 'new');
  await f.control.tick();
  assert.equal(f.control.schedules.list(dm.chatId)[0].running, false);
});

test('[REQ-044] one failed queue receipt cannot prevent another session from running its timer', async t => {
  const f = setup(t);
  f.sessions = [{ ...a, status: 'working' }, b];
  await f.control.send(a, 'queued', dm);
  await f.router.dispatch(dm, '/schedule add --target other --name poll --every 1m check');
  f.sessions = [a, b];
  f.fail = true;
  f.time += 60000;
  await f.control.tick();
  assert.ok(f.calls.some(([id, text]) => id === b.sessionId && text === 'check'));
});

test('[REQ-046] a final pre-write busy check preserves FIFO order and expiry across a restart', async t => {
  const f = setup(t);
  f.sessions = [{ ...a, status: 'working' }];
  await f.control.send(a, 'review one', dm);
  await f.control.send(a, 'review two', dm);
  const key = `control:queue:${a.sessionId}`;
  const before = f.store.getJson(key);
  f.sessions = [a];
  f.time += 5000;
  const racing = createControl({
    store: f.store, tasks: f.tasks, authorized: () => true, now: () => f.time,
    discover: async () => ({ sessions: f.sessions }), read: () => ({}),
    submit: async () => ({ ok: false, busy: true, error: 'working' }),
  });
  await racing.tick();
  assert.deepEqual(f.store.getJson(key), before);
  const restarted = f.start();
  await restarted.tick();
  f.end(a, 'done');
  await restarted.tick();
  assert.deepEqual(f.calls, [[a.sessionId, 'review one'], [a.sessionId, 'review two']]);
});

test('[REQ-048] unavailable Grok text is a delivery warning, not an empty success, for tasks and subscriptions', async t => {
  const f = setup(t);
  await f.control.watch(dm, a);
  const task = f.tasks.create({ name: b.name, paneId: b.paneId, cwd: b.cwd, task: 'work', chatId: dm.chatId });
  f.tasks.linkSession(task.id, { sessionId: b.sessionId, kind: 'grok' });
  f.time = Date.now() + 100;
  for (const s of [a, b]) f.events.push({ sessionId: s.sessionId, reply: '',
    turnEnd: { time: f.time, data: { reason: { kind: 'reply-unavailable' } } } });
  await f.control.tick();
  assert.equal(f.sent.length, 2);
  for (const { text } of f.sent) {
    assert.match(text, /⚠️.*未能读取.*正文/);
    assert.doesNotMatch(text, /✅|没有可见的文字回复/);
  }
});
