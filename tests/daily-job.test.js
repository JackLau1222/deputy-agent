import test from 'node:test';
import assert from 'node:assert/strict';
import { createDailyReportJob } from '../src/daily-job.js';

function harness({ buildFails = false, chatId = 'oc_test' } = {}) {
  const sent = [];
  let built = 0;
  const job = createDailyReportJob({
    buildReport: async ({ chatId: target }) => {
      built += 1;
      if (buildFails) throw new Error('[atlassian] HTTP 404: Session not found');
      return { text: `日报正文 for ${target}`, stats: { total: 7 } };
    },
    sendText: async (target, text) => {
      sent.push({ target, text });
      return ['mid'];
    },
    resolveChatId: () => chatId,
  });
  return { job, sent, built: () => built };
}

/* ------------------------------ REQ-013 ------------------------------ */

test('[REQ-013] 成功时把正文发出去', async () => {
  const { job, sent } = harness();
  const res = await job();
  assert.equal(res.ok, true);
  assert.deepEqual(res.stats, { total: 7 });
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /日报正文/);
});

test('[REQ-013] 生成失败必须推一条带原因的告警，而不是静默', async () => {
  const { job, sent } = harness({ buildFails: true });
  const res = await job();

  assert.equal(res.ok, false);
  assert.match(res.error, /Session not found/);
  assert.equal(sent.length, 1, '失败也必须发消息');
  assert.match(sent[0].text, /⚠️/);
  assert.match(sent[0].text, /Session not found/, '告警里要带失败原因');
  assert.match(sent[0].text, /\/report/, '提示用户如何补跑');
});

test('[REQ-013] 没有可投递会话时返回 no-chat 且不发消息', async () => {
  const { job, sent } = harness({ chatId: '' });
  const res = await job();
  assert.deepEqual(res, { ok: false, reason: 'no-chat' });
  assert.equal(sent.length, 0);
});

test('[REQ-013] 发送失败不应把异常抛回调度器', async () => {
  const job = createDailyReportJob({
    buildReport: async () => {
      throw new Error('boom');
    },
    sendText: async () => {
      throw new Error('feishu down');
    },
    resolveChatId: () => 'oc_test',
  });
  const res = await job(); // 不得 throw
  assert.equal(res.ok, false);
});
