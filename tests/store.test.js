import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-store-'));
  const store = createStore(path.join(dir, 'test.db'));
  return { store, dir };
}

/* ------------------------------ REQ-003 ------------------------------ */

test('[REQ-003] 相同事件 id 只处理一次', () => {
  const { store } = tempStore();
  assert.equal(store.markEvent('evt-1'), true);
  assert.equal(store.markEvent('evt-1'), false, '重投必须被识别');
  assert.equal(store.markEvent('evt-2'), true, '不同 id 互不影响');
});

test('[REQ-003] 空 id 视为可处理（不写库、不阻塞）', () => {
  const { store } = tempStore();
  assert.equal(store.markEvent(undefined), true);
  assert.equal(store.markEvent(''), true);
});

/* ------------------------------ REQ-004 ------------------------------ */

test('[REQ-004] history 返回最近 N 条且为时间正序', () => {
  const { store } = tempStore();
  store.appendMessage('c1', 'user', '第一句');
  store.appendMessage('c1', 'assistant', '第二句');
  store.appendMessage('c1', 'user', '第三句');
  store.appendMessage('c2', 'user', '别的会话');

  const all = store.history('c1', 10);
  assert.deepEqual(all.map((m) => m.content), ['第一句', '第二句', '第三句']);
  assert.deepEqual(all.map((m) => m.role), ['user', 'assistant', 'user']);

  const lastTwo = store.history('c1', 2);
  assert.deepEqual(lastTwo.map((m) => m.content), ['第二句', '第三句']);
});

test('[REQ-004] clearHistory 只清当前会话', () => {
  const { store } = tempStore();
  store.appendMessage('c1', 'user', 'a');
  store.appendMessage('c2', 'user', 'b');
  store.clearHistory('c1');
  assert.equal(store.history('c1').length, 0);
  assert.equal(store.history('c2').length, 1);
});

test('[REQ-004] kv 支持 JSON 往返与缺省值', () => {
  const { store } = tempStore();
  assert.equal(store.getJson('missing', { d: 1 }).d, 1);
  store.setJson('obj', { a: [1, 2], b: 'x' });
  assert.deepEqual(store.getJson('obj'), { a: [1, 2], b: 'x' });
  store.setJson('obj', []);
  assert.deepEqual(store.getJson('obj'), []);
});

/* ------------------------------ REQ-018 ------------------------------ */

test('[REQ-018] 自改记录只有 applied/rolled_back 才进待上报队列', () => {
  const { store } = tempStore();
  const editing = store.createSelfedit({ request: '改 A', headBefore: 'aaa' });
  const failed = store.createSelfedit({ request: '改 B', headBefore: 'bbb' });
  const applied = store.createSelfedit({ request: '改 C', headBefore: 'ccc' });
  const rolled = store.createSelfedit({ request: '改 D', headBefore: 'ddd' });

  store.updateSelfedit(failed, { status: 'verify_failed' });
  store.updateSelfedit(applied, { status: 'applied', headAfter: 'ccc2', verifyOk: 1 });
  store.updateSelfedit(rolled, { status: 'rolled_back' });

  const pending = store.pendingSelfeditNotices().map((r) => r.id);
  assert.deepEqual(pending, [applied, rolled], 'editing 与 verify_failed 不该上报');
  assert.ok(!pending.includes(editing));

  store.markSelfeditNotified(applied);
  assert.deepEqual(store.pendingSelfeditNotices().map((r) => r.id), [rolled], '已上报的不再重复');
});

test('[REQ-018] 启动记录与健康标记', () => {
  const { store } = tempStore();
  const boot = store.recordBoot({ pid: 1234, version: 'abc1234' });
  const latest = store.latestBoot();
  assert.equal(latest.id, boot);
  assert.equal(latest.healthy_at, null, '启动时还没健康');

  store.markBootHealthy(boot);
  assert.ok(store.latestBoot().healthy_at > 0);
  assert.equal(store.countBootsSince(Date.now() - 60_000), 1);
});

test('[REQ-018] 频率统计只数最近一小时', () => {
  const { store } = tempStore();
  store.createSelfedit({ request: 'a' });
  store.createSelfedit({ request: 'b' });
  assert.equal(store.countSelfeditSince(Date.now() - 3_600_000), 2);
  assert.equal(store.countSelfeditSince(Date.now() + 1000), 0);
});
