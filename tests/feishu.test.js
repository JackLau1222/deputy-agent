import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { splitText, buildMarkdownCard, buildProgressCard, createProgressCardController, getClient, sendRichReply } from '../src/feishu.js';
import { config } from '../src/config.js';

/* ------------------------------ REQ-010 ------------------------------ */

test('[REQ-010] 短文本原样返回单条', () => {
  assert.deepEqual(splitText('你好'), ['你好']);
});

test('[REQ-010] 空文本给占位而不是空串', () => {
  assert.deepEqual(splitText(''), ['（空消息）']);
  assert.deepEqual(splitText('   \n  '), ['（空消息）']);
});

test('[REQ-010] 长文本按行切分且拼接后与原文一致', () => {
  const text = Array.from({ length: 200 }, (_, i) => `第 ${i} 行内容`).join('\n');
  const chunks = splitText(text, 200);
  assert.ok(chunks.length > 1, '应该切成多条');
  assert.ok(chunks.every((c) => c.length <= 200), '每条不超限');
  assert.equal(chunks.join('\n'), text, '不得丢字符');
});

test('[REQ-010] 单行超长时硬切，不整段丢弃', () => {
  const line = 'x'.repeat(500);
  const chunks = splitText(line, 120);
  assert.equal(chunks.length, 5);
  assert.equal(chunks.join(''), line);
  assert.ok(chunks.every((c) => c.length <= 120));
});

test('[REQ-010] 首尾空白被裁掉', () => {
  assert.deepEqual(splitText('\n\n  abc  \n\n'), ['abc']);
});

/* ------------------------------ REQ-026 ------------------------------ */

test('[REQ-026] 构造 Schema 2.0 Markdown 卡片与实时进度卡片', () => {
  const card = buildMarkdownCard({
    title: 'Jira 日报',
    markdown: '| 单号 | 状态 |\n|---|---|\n| A-1 | Open |',
    footer: '2 步 · 1.2s',
  });
  assert.equal(card.schema, '2.0');
  assert.deepEqual(card.config, { update_multi: true });
  assert.equal(card.header.title.content, 'Jira 日报');
  assert.equal(card.body.elements[0].tag, 'markdown');
  assert.match(card.body.elements[0].content, /A-1/);
  assert.equal(card.body.elements[1].tag, 'hr');
  assert.match(card.body.elements[2].content, /1\.2s/);

  const prog = buildProgressCard({ title: '正在处理…', steps: ['调用 `jira_search`…', '调用 `now`…'] });
  assert.equal(prog.schema, '2.0');
  assert.equal(prog.header.template, 'wathet');
  assert.match(prog.body.elements[0].content, /- 调用 `jira_search`…/);
});

test('[REQ-026] 进度卡片收尾等待在途更新，之后不再发送或更新', { timeout: 2000 }, async () => {
  const sent = Promise.withResolvers();
  const patched = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const progress = createProgressCardController({
    chatId: 'oc_1',
    throttleMs: 0,
    build: ({ steps }) => steps,
    sendCardFn: async (chatId, steps) => {
      events.push(['send', chatId, steps]);
      sent.resolve();
      return 'm1';
    },
    updateCardFn: async (id, steps) => {
      events.push(['patch', id, steps]);
      patched.resolve();
      await release.promise;
      events.push(['patch done']);
    },
  });
  progress.push('first');
  await sent.promise;
  progress.push('second');
  await patched.promise;
  progress.push('queued');
  let closed = false;
  const finalized = progress.finalize().then((id) => {
    closed = true;
    return id;
  });
  progress.push('too late');
  await Promise.resolve();
  assert.equal(closed, false, 'finalize 应等待在途更新');
  release.resolve();
  assert.equal(await finalized, 'm1');
  progress.push('also too late');
  assert.equal(await progress.finalize(), 'm1');
  assert.deepEqual(events, [
    ['send', 'oc_1', ['first']], ['patch', 'm1', ['first', 'second']], ['patch done'],
  ]);
});

test('[REQ-026] 收尾等待排队的初始卡片，取消未执行的节流更新', async () => {
  const events = [];
  const opts = {
    chatId: 'oc_1',
    throttleMs: 60_000,
    sendCardFn: async () => { events.push('send'); return 'm1'; },
    updateCardFn: async () => { events.push('patch'); },
  };
  const progress = createProgressCardController(opts);
  progress.push('started');
  const finalized = progress.finalize();
  assert.equal(await finalized, 'm1');
  const throttled = createProgressCardController(opts);
  throttled.push('next');
  await setImmediate();
  throttled.push('wait for throttle');
  assert.equal(await throttled.finalize(), 'm1');
  throttled.push('too late');
  assert.deepEqual(events, ['send', 'send']);
});

test('[REQ-026] 回复过长或补丁失败时先标记进度卡片已完成，再发送正文', async (t) => {
  const oldConfig = { ...config.feishu };
  const oldCardsEnabled = config.feishuUi.cardsEnabled;
  config.feishu.appId = 'cli_test';
  config.feishu.appSecret = 'test-secret';
  config.feishuUi.cardsEnabled = true;
  t.after(() => {
    Object.assign(config.feishu, oldConfig);
    config.feishuUi.cardsEnabled = oldCardsEnabled;
  });
  const events = [];
  const message = getClient().im.message;
  t.mock.method(message, 'patch', async ({ path, data }) => {
    const card = JSON.parse(data.content);
    events.push(['patch', path.message_id, card.header?.title.content]);
    return { code: card.header?.title.content === '已完成' ? 0 : 400 };
  });
  t.mock.method(message, 'create', async ({ data }) => {
    assert.equal(data.msg_type, 'text');
    events.push(['text', JSON.parse(data.content).text]);
    return { code: 0, data: { message_id: 'text-result' } };
  });

  assert.deepEqual(await sendRichReply('oc_1', 'short', { title: 'Result', cardMessageId: 'm1' }), ['text-result']);
  assert.deepEqual(events, [
    ['patch', 'm1', 'Result'], ['patch', 'm1', '已完成'], ['text', 'short'],
  ]);
  events.length = 0;
  const long = 'x'.repeat(6001);
  await sendRichReply('oc_1', long, { cardMessageId: 'm2' });
  assert.deepEqual(events[0], ['patch', 'm2', '已完成']);
  assert.equal(events.slice(1).map((event) => event[1]).join(''), long);
});
