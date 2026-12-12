import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../src/store.js';
import { resolveReplyBinding } from '../src/reply-routing.js';
import { createCommandRouter } from '../src/commands.js';
import { createModuleHost } from '../src/modules/host.js';
import { createModuleOutputPolicy } from '../src/modules/output.js';
import { createModuleRunner } from '../src/modules/runner.js';
import { loadModuleRegistry } from '../src/modules/registry.js';

function fixture(t, schedules = [{ job: 'poll', every: '15s' }]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-test-'));
  const configPath = path.join(cwd, 'modules.json');
  const dataRoot = cwd;
  const entry = { id: 'sample', commands: ['/sample'], cwd, schedules, command: ['node', 'run.cjs'] };
  fs.writeFileSync(configPath, JSON.stringify({ modules: [entry] }));
  const store = createStore(':memory:');
  t.after(() => { store.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const state = { t: +new Date(2026, 3, 1, 12), sent: [], texts: [] };
  const deps = { configPath, dataRoot, store, now: () => state.t, resolveChatId: () => 'a',
    sendText(chat, text) { state.texts.push(text); },
    deliver(chat, text) { state.sent.push(text); return ['m' + state.sent.length]; } };
  const runner = createModuleRunner(deps);
  const outputPolicy = createModuleOutputPolicy(deps);
  return { ...deps, state, runner, outputPolicy, entry };
}

async function until(fn) {
  for (let i = 0; i < 300; i++) {
    if (fn()) return;
    await delay(10);
  }
  assert.fail('等待模块超时');
}

test('[REQ-050] 注册隔离、协议、截断及同步中止', async t => {
  const { configPath, dataRoot, entry, runner } = fixture(t);
  fs.writeFileSync(configPath, JSON.stringify([{}, { ...entry, cwd: '.' }, { ...entry, commands: ['/help'] }, entry]));
  const { modules: [mod], errors } = loadModuleRegistry({ configPath, defaultDataRoot: dataRoot, reservedCommands: () => new Set(['/help']) });
  assert.equal(errors.length, 3);
  assert.equal(mod.command[0], process.execPath);
  const script = path.join(dataRoot, 'run.cjs');
  const run = () => runner.run({ mod, request: { type: 'schedule' } });
  fs.writeFileSync(script, `const r = JSON.parse(require('fs').readFileSync(0));
    console.log(JSON.stringify({ok:r.v===1 && process.argv[2]==='--deputy-v1' && process.env.DEPUTY_MODULE_ID==='sample'}))`);
  assert.ok((await run()).ok);
  fs.writeFileSync(script, "process.stdout.write(' '.repeat(2100000)+'{}')");
  assert.match((await run()).error, /2MB/);
  fs.writeFileSync(script, 'setInterval(()=>{},1000)');
  const active = run();
  runner.abortAll();
  assert.ok((await active).aborted);
});

test('[REQ-050] 同一模块串行、队列上限与同步停止', async t => {
  const deps = fixture(t);
  const calls = [];
  let stopped = false;
  const host = createModuleHost({ ...deps, maxQueuePerModule: 2, runner: {
    run: () => new Promise(resolve => calls.push(resolve)), abortAll: () => { stopped = true; },
  } });
  await host.start();
  for (let i = 0; i < 3; i++) assert.equal(host.handleCommand({ chatId: 'a' }, '/sample'), true);
  await delay(0);
  assert.equal(calls.length, 1);
  assert.match(deps.state.texts[0], /繁忙/);
  calls[0]({ ok: true });
  await until(() => calls.length === 2);
  host.stop();
  assert.ok(stopped);
  calls[1]({ ok: true });
});

test('[REQ-052] 非阻塞定时、错过间隔合并、定点补跑窗口和空闲零写入', async t => {
  const deps = fixture(t, [{ job: 'poll', every: '15s' }, { job: 'recent', at: ['08:00'] }, { job: 'old', at: ['05:00'] }]);
  const jobs = [];
  const gate = Promise.withResolvers();
  const host = createModuleHost({ ...deps, runner: { run({ request }) { jobs.push(request.job); return gate.promise; }, abortAll() {} } });
  await host.start();
  await host.tick();
  assert.deepEqual(jobs, ['poll']);
  gate.resolve({ ok: true });
  await delay(0);
  deps.state.t += 120001;
  await host.tick();
  await delay(0);
  assert.deepEqual(jobs, ['poll', 'recent', 'poll']);
  let writes = 0;
  deps.store.setJson = () => writes++;
  await host.tick();
  assert.equal(writes, 0);
  host.stop();
});

test('[REQ-052] 失败退避与健康提醒限频', async t => {
  const deps = fixture(t);
  const host = createModuleHost({ ...deps, runner: { run: async () => ({ ok: false, error: '失败' }), abortAll() {} } });
  await host.start();
  for (const minutes of [1, 5, 15, 15]) {
    await host.tick();
    await delay(0);
    assert.equal(deps.store.getJson('mod:state:sample').backoffUntil, deps.state.t + minutes * 60000);
    deps.state.t += minutes * 60000;
  }
  assert.equal(deps.state.sent.length, 1);
  host.stop();
});

test('[REQ-054] 管理、动态帮助授权、试运行可见、引用状态并延续绑定', async t => {
  const deps = fixture(t);
  const { state, store, dataRoot } = deps;
  fs.writeFileSync(path.join(dataRoot, 'run.cjs'), `const r=JSON.parse(require('fs').readFileSync(0));
    if (r.type !== 'schedule') {
      const assert = require('node:assert/strict');
      assert.deepEqual(r.chat, {chatId:'a',chatType:'p2p'});
      assert.ok(!('chatId' in r));
    }
    console.log(JSON.stringify({ok:true,outputs:[{kind:'notice',title:'样例',markdown:'内容'}],reply:{markdown:r.text||'响应',
      replyContext:r.type==='command'?{n:1}:undefined}}))`);
  const modules = createModuleHost({ ...deps, reservedCommands: () => router.reservedTriggers() });
  const router = createCommandRouter({ ...deps, modules, control: { authorized: msg => msg.allowed } });
  await modules.start();
  const msg = { chatId: 'a', chatType: 'p2p', allowed: true };
  const dispatch = (text, allowed = true) => router.dispatch({ ...msg, allowed }, text);
  await dispatch('/help', false);
  assert.doesNotMatch(state.texts.at(-1), /\/sample/);
  await dispatch('/sample', false);
  assert.match(state.texts.at(-1), /授权/);
  await dispatch('/help');
  assert.match(state.texts.at(-1), /\/sample/);
  await dispatch('/mod list');
  assert.match(state.texts.at(-1), /sample/);
  await dispatch('/mod pause sample');
  assert.ok(!modules.matchCommand('/sample'));
  await dispatch('/mod resume sample');
  await dispatch('/mod mode sample dry-run');
  await dispatch('/modules reload');
  await dispatch('/mod run sample poll');
  assert.match(state.texts.at(-1), /入队/);
  await until(() => state.texts.at(-1).includes('成功'));
  await dispatch('/mod status sample');
  assert.match(state.texts.at(-1), /样例/);
  assert.equal(store.recentModuleDryRuns('sample')[0].kind, 'notice');
  await dispatch('/sample');
  await until(() => state.sent.length === 1);
  const binding = resolveReplyBinding(store, { ...msg, parentId: 'm1' });
  assert.equal(modules.handleReply(msg, binding, '状态'), true);
  await until(() => state.sent.length === 2);
  assert.equal(state.sent[1], '状态');
  assert.equal(store.getJson('reply:msg:m2').replyContext.n, 1);
  modules.stop();
});
