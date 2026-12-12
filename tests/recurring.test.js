import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecurring } from '../src/recurring.js';

const minute = 60_000;
const owner = { chatType: 'p2p', chatId: 'private', openId: 'alice' };
const session = { sessionId: 'original-id', kind: 'grok', cwd: '/work', taskId: 7 };
const add = 'add --name check --every 30m --target #7 inspect status';

function fixture(overrides = {}) {
  const kv = new Map();
  const calls = { resolve: [], send: [], spawn: [], notify: [] };
  let time = 0;
  const restart = () => createRecurring({
    store: {
      getJson: (key, fallback) => kv.has(key) ? JSON.parse(kv.get(key)) : fallback,
      setJson: (key, value) => kv.set(key, JSON.stringify(value)),
    },
    now: () => time,
    resolve: async (...args) => { calls.resolve.push(args); return { session }; },
    send: async (...args) => { calls.send.push(args); return { ok: true }; },
    spawn: async (input, msg) => {
      calls.spawn.push([input, msg]);
      return { ok: true, ...session, agent: input.agent, name: input.name };
    },
    notify: async (...args) => { calls.notify.push(args); },
    ...overrides,
  });
  const jobs = restart();
  return {
    jobs, calls, restart, advance: (minutes) => { time += minutes * minute; },
    command: (text, msg = owner) => jobs.command(msg, text.split(' ')),
  };
}

test('[REQ-040] spawn once now, persist the running session, and send only to that session after restart', async () => {
  const { command, calls, restart, advance } = fixture();
  assert.match(await command('add --name check --every 30m --agent grok --cwd /work --model fast inspect --all'), /已创建/);
  assert.deepEqual(calls.spawn, [[{
    name: 'check', agent: 'grok', cwd: '/work', model: 'fast', task: 'inspect --all',
  }, owner]]);
  const jobs = restart();
  const [job] = jobs.list(owner.chatId);
  assert.equal(job.running, true);
  assert.equal(job.taskId, 7);
  assert.equal(job.sessionId, session.sessionId);
  advance(30);
  await jobs.tick();
  assert.equal(calls.send.length, 0);
  assert.deepEqual(jobs.complete('other', { reply: 'NO_CHANGE' }), { silent: false });
  assert.equal(jobs.list(owner.chatId)[0].running, true);
  assert.deepEqual(jobs.complete(session.sessionId, { reply: 'NO_CHANGE' }), { silent: true });
  advance(30);
  await jobs.tick();
  assert.equal(calls.spawn.length, 1);
  assert.deepEqual(calls.resolve, [[session.sessionId, owner]]);
  assert.equal(calls.send.length, 1);
  const [[target, text, msg]] = calls.send;
  assert.equal(target.sessionId, session.sessionId);
  assert.equal(target.taskId, session.taskId);
  assert.equal(text, 'inspect --all');
  assert.deepEqual(msg, owner);
});

test('[REQ-049] a quoted schedule model keeps its words separate from the task and stores the resolved ID', async () => {
  const { command, jobs } = fixture({
    spawn: async input => {
      assert.equal(input.model, 'Gemini Neon');
      assert.equal(input.task, 'inspect --all');
      return { ...session, ok: true, model: 'gemini-4-neon' };
    },
  });
  const result = await command('add --name check --every 30m --model "Gemini Neon" inspect --all');
  assert.match(result, /gemini-4-neon/);
  assert.equal(jobs.list(owner.chatId)[0].model, 'gemini-4-neon');
});

test('[REQ-040] bind a target without launching, coalesce downtime and claim before awaiting delivery', async () => {
  const delivery = Promise.withResolvers();
  const started = Promise.withResolvers();
  let count = 0;
  const { command, calls, restart, advance } = fixture({
    send: async () => { count++; started.resolve(); return delivery.promise; },
  });
  await command(add);
  assert.deepEqual(calls.resolve, [['#7', owner]]);
  const jobs = restart();
  advance(29);
  await jobs.tick();
  assert.equal(count, 0);
  advance(98);
  const first = jobs.tick();
  await started.promise;
  assert.equal(restart().list(owner.chatId)[0].running, true);
  await jobs.tick();
  delivery.resolve({ ok: true });
  await first;
  jobs.complete(session.sessionId, { reply: 'ok' });
  await jobs.tick();
  assert.equal(count, 1);
  assert.equal(calls.spawn.length, 0);
  assert.deepEqual(calls.resolve.map(([ref]) => ref), ['#7', session.sessionId]);
});

test('[REQ-040] list, pause, resume and remove are scoped to the private chat and creator', async () => {
  const { command, jobs, calls, advance, restart } = fixture();
  for (const msg of [{ ...owner, chatType: 'group' }, { ...owner, openId: '' }]) {
    assert.match(await command(add, msg), /私聊|身份/);
  }
  assert.equal(calls.resolve.length, 0);
  await command(add);
  const [job] = jobs.list(owner.chatId);
  assert.match(await command('list'), /check.*30m/);
  assert.deepEqual(jobs.list('elsewhere'), []);
  for (const msg of [{ ...owner, chatId: 'elsewhere' }, { ...owner, openId: 'bob' }]) {
    assert.doesNotMatch(await command('list', msg), /check/);
    assert.match(await command('pause check', msg), /找不到/);
    assert.match(await command(`remove #${job.id}`, msg), /找不到/);
  }
  assert.match(await command(`pause #${job.id}`), /已暂停/);
  advance(80);
  await restart().tick();
  assert.equal(calls.send.length, 0);
  assert.match(await command('resume check'), /已恢复/);
  advance(30);
  await jobs.tick();
  assert.equal(calls.send.length, 1);
  assert.match(await command('remove check'), /已删除/);
  assert.deepEqual(restart().list(owner.chatId), []);
  assert.deepEqual(jobs.complete(session.sessionId, { reply: '无变化' }), { silent: false });
});

test('[REQ-040] invalid, duplicate, ambiguous and synthetic targets never fall back to a new session', async () => {
  const { command, calls, jobs } = fixture({
    resolve: async (ref) => {
      if (ref === 'ambiguous') return { error: '匹配到多个会话' };
      if (ref === 'pid') return { session: { sessionId: 'codex-pid-42', synthetic: true } };
      return { session };
    },
  });
  for (const input of ['add --name x --every 0m check', 'add --every 2h check',
    'add --name x --every 2h', 'add --name x --every 3d --agent unknown check',
    'add --name x --every 2h --target', 'add --name x --every 10x check']) {
    assert.match(await command(input), /用法|参数|缺少|间隔|不支持/);
  }
  assert.match(await command(add.replace('#7', 'ambiguous')), /多个/);
  assert.match(await command(add.replace('#7', 'pid')), /会话/);
  assert.deepEqual(jobs.list(owner.chatId), []);
  await Promise.all([command(add), command(add)]);
  assert.match(await command('add --name check --every 1h run'), /已存在/);
  assert.match(await command(add.replace('check', 'other')), /会话/);
  assert.equal(jobs.list(owner.chatId).length, 1);
  assert.equal(calls.spawn.length, 0);
});

test('[REQ-040] a launch without a concrete session ID reports failure and cannot launch again on tick', async () => {
  let launches = 0;
  const { command, jobs, advance } = fixture({
    spawn: async ({ agent }) => { launches++; assert.equal(agent, 'dsh'); return { ok: true, taskId: 8 }; },
  });
  assert.match(await command('add --name check --agent dsh --every 1h inspect'), /会话/);
  advance(120);
  await jobs.tick();
  assert.equal(launches, 1);
  assert.deepEqual(jobs.list(owner.chatId), []);
});

test('[REQ-047] a late Codex ID binds only to its recorded launch and does not spawn again after restart', async () => {
  let launches = 0;
  const { command, restart, advance, calls } = fixture({
    spawn: async () => {
      launches++;
      return { ok: true, mode: 'herdr', agent: 'codex', taskId: 9, sessionId: null,
        cwd: '/work', paneId: 'p1', terminalId: 'term1' };
    },
    resolve: async ref => ({ session: { sessionId: ref, kind: 'codex', cwd: '/work' } }),
  });
  assert.match(await command('add --name delayed --agent codex --every 1m inspect'), /等待.*#9/);
  const jobs = restart();
  advance(5);
  await jobs.tick();
  assert.equal(launches, 1);
  assert.equal(calls.send.length, 0);
  const task = { id: 9, chat_id: owner.chatId, pane_id: 'p1', _terminalId: 'term1', _kind: 'codex', session_id: 'real' };
  for (const change of [{ id: 8 }, { _terminalId: 'changed' }, { chat_id: 'other' }, { _kind: 'claude' }]) {
    jobs.linkTask({ ...task, ...change });
    assert.equal(jobs.list(owner.chatId)[0].sessionId, null);
  }
  jobs.linkTask(task);
  const restored = restart();
  assert.equal(restored.list(owner.chatId)[0].sessionId, 'real');
  restored.complete('real', { time: 100, launchTaskId: 9, reply: 'initial' });
  await restored.tick();
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0][0].sessionId, 'real');
  assert.equal(launches, 1);
});

test('[REQ-040] unavailable, wrong identity and busy sends alert at most hourly across restarts, then recover', async () => {
  let result = { session };
  let busy = true;
  const { command, advance, calls, restart } = fixture({
    resolve: async () => result,
    send: async (target) => {
      calls.send.push(target);
      return busy ? { ok: false, busy: true } : { ok: true };
    },
  });
  await command(add);
  result = { error: '窗口离线' };
  advance(30);
  await restart().tick();
  assert.equal(calls.notify.length, 1);
  const [[chatId, text, target]] = calls.notify;
  assert.equal(chatId, owner.chatId);
  assert.match(text, /窗口离线/);
  assert.equal(target.sessionId, session.sessionId);
  result = { session: { ...session, sessionId: 'wrong' } };
  advance(30);
  await restart().tick();
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notify.length, 1);
  result = { session };
  advance(30);
  await restart().tick();
  assert.equal(calls.notify.length, 2);
  assert.match(calls.notify[1][1], /忙/);
  assert.equal(restart().list(owner.chatId)[0].running, false);
  busy = false;
  advance(30);
  await restart().tick();
  assert.equal(restart().list(owner.chatId)[0].running, true);
  assert.equal(calls.send.length, 2);
  assert.equal(calls.spawn.length, 0);
});

test('[REQ-040] a stalled turn alerts without unlocking or re-sending', async () => {
  const { command, jobs, advance, calls, restart } = fixture();
  await command(add);
  advance(30);
  await jobs.tick();
  advance(120);
  await restart().tick();
  await restart().tick();
  assert.equal(calls.send.length, 1);
  assert.equal(calls.notify.length, 1);
  assert.match(calls.notify[0][1], /超时|未完成/);
  assert.equal(restart().list(owner.chatId)[0].running, true);
});

test('[REQ-040] pause and resume during target lookup invalidate the old dispatch', async () => {
  const lookup = Promise.withResolvers();
  const { command, jobs, advance, calls } = fixture({
    resolve: async (ref) => ref === '#7' ? { session } : lookup.promise,
  });
  await command(add);
  advance(30);
  const pending = jobs.tick();
  await command('pause check');
  await command('resume check');
  lookup.resolve({ session });
  await pending;
  assert.equal(calls.send.length, 0);
  advance(30);
  await jobs.tick();
  assert.equal(calls.send.length, 1);
});

test('[REQ-040] preserve target metadata and refuse a different workspace even for a matching session ID', async () => {
  let live = { ...session, name: 'original' };
  const { command, jobs, calls, advance } = fixture({ resolve: async () => ({ session: live }) });
  await command(add);
  live = { ...session, cwd: '/elsewhere' };
  advance(30);
  await jobs.tick();
  assert.equal(calls.send.length, 0);
  assert.equal(calls.notify[0][2].name, 'original');
  live = { ...session, taskId: undefined };
  advance(30);
  await jobs.tick();
  assert.equal(calls.send[0][0].taskId, 7);
  assert.equal(calls.send[0][0].name, 'original');
});

test('[REQ-040] suppress only unchanged successful scheduled replies, including repeated results across restart', async () => {
  const { command, advance, restart } = fixture();
  await command(add);
  for (const [reply, failed, silent] of [
    ['new result', false, false], [' new result ', false, true], ['changed', false, false],
    ['无变化。', false, true], ['NO_CHANGE', true, false], ['changed', false, false],
    ['无变化，但检查报错', false, false],
  ]) {
    advance(30);
    const jobs = restart();
    await jobs.tick();
    assert.deepEqual(jobs.complete(session.sessionId, { reply, failed }), { silent });
    assert.deepEqual(jobs.complete(session.sessionId, { reply: 'NO_CHANGE' }), { silent: false });
  }
});
