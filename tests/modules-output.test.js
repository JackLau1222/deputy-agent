import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/store.js';
import { createModuleOutputPolicy, quietWindowEnd } from '../src/modules/output.js';
import { bindModuleReply } from '../src/reply-routing.js';

function fixture(t) {
  const store = createStore(':memory:');
  t.after(() => store.close());
  const mod = { id: 'sample', output: { mode: 'live', quietHours: '23:00-08:00', maxPerHour: 0 } };
  const state = { t: +new Date(2026, 5, 1, 12), chat: 'a', sent: [] };
  const policy = createModuleOutputPolicy({ store, bindReply: bindModuleReply, resolveChatId: () => state.chat, now: () => state.t,
    deliver(chat, markdown, opts) {
      if (state.fail) throw new Error('失败');
      state.sent.push({ chat, markdown, opts });
      return ['m' + state.sent.length];
    } });
  const item = { kind: 'alert', priority: 'normal', title: '测试', markdown: 'x'.repeat(6000), replyContext: { n: 1 } };
  return { store, state, mod, item, enqueue: (items, opts) => policy.enqueue(mod, items, opts),
    flush: () => policy.flush(new Map([[mod.id, mod]])), counts: () => store.moduleOutboxSummary(mod.id) };
}

test('[REQ-053] 原子回滚、试运行不占去重键、延迟解析目标、发送重试和清理', async t => {
  const { store, state, item, enqueue, flush, counts } = fixture(t);
  item.dedupeKey = 'a';
  assert.throws(() => enqueue([item, { ...item, replyContext: 1n }]));
  assert.equal(counts().pending, 0);
  enqueue([item], { modeOverride: 'dry-run' });
  assert.deepEqual(enqueue([item, item]), { inserted: 1, ignored: 1 });
  state.chat = '';
  await flush();
  assert.equal(counts().pending, 1);
  state.chat = 'b';
  state.t += 60000;
  state.fail = true;
  await flush();
  assert.equal(store.dueModuleOutbox(state.t).length, 0);
  state.fail = false;
  state.t += 60000;
  await flush();
  assert.equal(state.sent[0].chat, 'b');
  assert.equal(store.pruneModuleOutbox('other', state.t + 1), 0);
  assert.equal(store.pruneModuleOutbox('sample', state.t + 1), 2);
});

test('[REQ-053] 跨夜静默合并、紧急放行、限流后折叠并绑定', async t => {
  const { state, item, enqueue, flush, counts, store, mod } = fixture(t);
  state.t = +new Date(2026, 5, 1, 23, 1);
  const end = +new Date(2026, 5, 2, 8);
  assert.equal(quietWindowEnd('23:00-08:00', state.t), end);
  assert.equal(quietWindowEnd('23:00-08:00', end - 1), end);
  enqueue([...Array(40).fill(item), { ...item, priority: 'urgent' }]);
  await flush();
  assert.equal(counts().held, 40);
  state.t = end;
  await flush();
  assert.equal(state.sent.length, 2);
  assert.ok(state.sent[1].markdown.length <= 6000);
  assert.ok(store.getJson('reply:msg:m2').replyContext.rollup);
  mod.output.maxPerHour = 1;
  enqueue([item, item]);
  await flush();
  assert.equal(counts().held, 2);
  state.t += 3600001;
  await flush();
  assert.equal(counts().sent, 43);
  assert.equal(state.sent.length, 3);
});
