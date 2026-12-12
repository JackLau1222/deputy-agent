import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createModuleRpcServer } from '../src/modules/rpc.js';
import { buildRestrictedCliArgs, runCliAgent } from '../src/cli-agents.js';
import { listGrokSessions, listCliProcessSessions } from '../src/sessions.js';

function call({ socketPath, token }, body = { prompt: 'private', json: true }, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method: 'POST', path: '/v1/ai/complete', signal,
      headers: { Authorization: 'Bearer ' + token } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ code: res.statusCode, ...JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('[REQ-051] 私有套接字、授权与撤销、次数与截止时间、JSON 提取及元数据记账', async t => {
  const records = [];
  const rpc = createModuleRpcServer({ now: () => 100, store: {
    startRun(r) { records.push(r); return 1; }, finishRun(id, r) { records.push(r); },
  }, completeAi: async opts => {
    assert.equal(opts.timeoutMs, 18000);
    return { text: '结果：{"a":1}', usage: { tokensIn: 2 } };
  } });
  await rpc.start();
  t.after(() => rpc.close());
  assert.equal(fs.statSync(path.dirname(rpc.socketPath)).mode & 0o777, 0o700);
  const g = rpc.issueGrant({ moduleId: 'sample', maxCalls: 1, deadlineMs: 20100 });
  assert.equal((await call({ ...g, token: '0'.repeat(64) })).code, 401);
  assert.equal((await call(g, {})).code, 400);
  assert.equal((await call(g, { prompt: 'a'.repeat(270000) })).code, 413);
  assert.deepEqual((await call(g)).parsed, { a: 1 });
  assert.equal(records[0].task, 'module:sample ai');
  assert.equal(records[1].reply, null);
  assert.equal(records[1].tokensIn, 2);
  assert.doesNotMatch(JSON.stringify(records), /private|结果/);
  assert.equal((await call(g)).code, 429);
  g.revoke();
  assert.equal((await call(g)).code, 401);
  assert.equal((await call(rpc.issueGrant({ deadlineMs: 10099 }))).code, 504);
});

test('[REQ-051] 全局并发限制、排队撤销、客户端断开取消执行', { timeout: 5000 }, async t => {
  const signals = [];
  const rpc = createModuleRpcServer({ completeAi: ({ signal }) => new Promise((resolve, reject) => {
    signals.push(signal);
    signal.addEventListener('abort', () => reject(new Error()));
  }) });
  await rpc.start();
  t.after(() => rpc.close());
  const grant = () => rpc.issueGrant({ deadlineMs: Date.now() + 30000 });
  const g = grant(), queued = grant(), ctrl = new AbortController();
  const first = call(g, undefined, ctrl.signal).catch(() => null);
  const second = call(g);
  while (signals.length < 2) await delay(5);
  const third = call(queued);
  await delay(30);
  assert.equal(signals.length, 2);
  queued.revoke();
  assert.equal((await third).code, 401);
  ctrl.abort();
  await first;
  while (!signals.some(s => s.aborted)) await delay(5);
  g.revoke();
  await second;
  assert.ok(signals.every(s => s.aborted));
});

test('[REQ-051] 受限参数、临时目录清理及会话发现过滤', async () => {
  for (const backend of ['grok', 'claude']) {
    const args = buildRestrictedCliArgs(backend);
    assert.deepEqual(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 3), ['--tools', '', '--permission-mode']);
  }
  assert.ok(buildRestrictedCliArgs('codex').includes('read-only'));
  assert.throws(() => buildRestrictedCliArgs('custom'));
  let dir;
  await runCliAgent({ backend: 'claude', restricted: true, prompt: 'p', systemPrompt: 's', sessionId: 'old',
    runImpl: async (bin, args, { cwd, input }) => {
      dir = cwd;
      assert.equal(input, 's\n\np');
      assert.ok(!args.includes('old'));
      const file = path.join(cwd, 'sessions');
      fs.writeFileSync(file, JSON.stringify([{ session_id: 's', pid: 1, cwd }]));
      assert.deepEqual(listGrokSessions({ file, pidAliveFn: () => true }), []);
      const runSync = cmd => ({ status: 0, stdout: cmd === 'ps' ? '123 00:10 claude' : 'n' + cwd });
      assert.deepEqual(listCliProcessSessions({ runSync }), []);
      return { code: 0, stdout: '{"result":"ok"}' };
    } });
  assert.ok(!fs.existsSync(dir));
});
