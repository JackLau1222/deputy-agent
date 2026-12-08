import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createStore } from '../src/store.js';
import {
  createOnceTaskRegistry,
  formatLocalDateTime,
  parseLocalDateTime,
  ONCE_CANCELED,
  ONCE_FIRED,
  ONCE_MISSED,
  ONCE_PENDING,
} from '../src/once-tasks.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'scripts/once.mjs');
const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** Local 2026-12-09 16:00 — the exact scenario from the request. */
const BASE = new Date(2026, 11, 9, 16, 0, 0, 0).getTime();

function harness({ graceMs = 30 * 60_000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-once-'));
  const db = createStore(path.join(dir, 'once.db'));
  const registry = createOnceTaskRegistry(db, { graceMs, logger: silent });
  return {
    db,
    registry,
    dir,
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------ REQ-022 ------------------------------ */

test('[REQ-022] 时间按本地时区解析到分钟，非法输入被拒绝', () => {
  const ok = parseLocalDateTime('2026-12-09 16:00');
  assert.equal(ok.error, undefined);
  assert.equal(ok.ms, BASE);
  assert.equal(ok.text, '2026-12-09 16:00');
  // `T` 分隔符同样接受，秒被归零（分钟精度）
  assert.equal(parseLocalDateTime('2026-12-09T18:00').ms, BASE + 2 * 3600_000);
  assert.equal(formatLocalDateTime(BASE + 2 * 3600_000), '2026-12-09 18:00');

  assert.match(parseLocalDateTime('2026/12/09 16:00').error, /YYYY-MM-DD HH:MM/);
  assert.match(parseLocalDateTime('2026-12-09').error, /YYYY-MM-DD HH:MM/);
  assert.match(parseLocalDateTime('2026-02-30 10:00').error, /无效的日期时间/);
  assert.match(parseLocalDateTime('2026-12-09 24:00').error, /无效的日期时间/);
});

test('[REQ-022] 新增后可列出、可按 id 取消，取消后不再待触发', () => {
  const h = harness();
  try {
    const row = h.registry.add({ at: BASE, text: '开会', chatId: 'oc_admin', now: BASE - 3600_000 });
    assert.match(row.id, /^[a-z0-9]{8}$/);
    assert.equal(row.due_at, BASE);
    assert.equal(row.status, ONCE_PENDING);
    assert.equal(row.created_at, BASE - 3600_000);

    const pending = h.registry.pending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].text, '开会');

    const res = h.registry.cancel(row.id);
    assert.equal(res.ok, true);
    assert.equal(res.task.status, ONCE_CANCELED);
    assert.equal(h.registry.pending().length, 0);

    assert.deepEqual(h.registry.cancel('nope'), { ok: false, reason: 'not-found' });
    assert.deepEqual(h.registry.cancel(row.id), { ok: false, reason: 'not-pending', task: h.registry.get(row.id) });
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] 到点只发送一次，触发后自动失效', async () => {
  const h = harness();
  try {
    const row = h.registry.add({ at: BASE, text: '该走了', now: BASE - 60_000 });
    const sent = [];
    const now = BASE + 5000;

    const first = await h.registry.runDue({
      send: async (chatId, text) => sent.push({ chatId, text }),
      resolveChatId: () => 'oc_admin',
      now,
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].action, 'sent');
    assert.deepEqual(sent, [{ chatId: 'oc_admin', text: '该走了' }]);

    const fired = h.registry.get(row.id);
    assert.equal(fired.status, ONCE_FIRED);
    assert.ok(fired.fired_at >= now);

    const second = await h.registry.runDue({
      send: async () => assert.fail('不应再次发送'),
      resolveChatId: () => 'oc_admin',
      now: now + 60_000,
    });
    assert.equal(second.length, 0);
    assert.equal(sent.length, 1);
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] 宽限期内补发一次，并在正文标注原定时间', async () => {
  const h = harness();
  try {
    h.registry.add({ at: BASE, text: '17:00 的会', now: BASE - 60_000 });
    const sent = [];
    const outcomes = await h.registry.runDue({
      send: async (chatId, text) => sent.push(text),
      resolveChatId: () => 'oc_admin',
      now: BASE + 5 * 60_000,
    });

    assert.equal(outcomes[0].action, 'sent-late');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^17:00 的会/);
    assert.match(sent[0], /补发：原定 2026-12-09 16:00/);
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] 超过宽限期不补发，标记 missed 且永不发送', async () => {
  const h = harness({ graceMs: 30 * 60_000 });
  try {
    const row = h.registry.add({ at: BASE, text: '迟到的提醒', now: BASE - 60_000 });
    const outcomes = await h.registry.runDue({
      send: async () => assert.fail('超过宽限不应发送'),
      resolveChatId: () => 'oc_admin',
      now: BASE + 31 * 60_000,
    });

    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].action, 'missed');
    const after = h.registry.get(row.id);
    assert.equal(after.status, ONCE_MISSED);
    assert.equal(after.fired_at, null);
    assert.equal(h.registry.pending().length, 0);
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] --dry-run 只报告将要发送什么，不发送也不改状态', async () => {
  const h = harness();
  try {
    const row = h.registry.add({ at: BASE, text: '预演内容', now: BASE - 60_000 });
    const now = BASE + 5000;

    const outcomes = await h.registry.runDue({
      send: async () => assert.fail('dry-run 不应发送'),
      resolveChatId: () => 'oc_admin',
      now,
      dryRun: true,
    });

    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].action, 'would-send');
    assert.equal(outcomes[0].text, '预演内容');
    assert.equal(outcomes[0].task.chat_id, null);

    const untouched = h.registry.get(row.id);
    assert.equal(untouched.status, ONCE_PENDING);
    assert.equal(untouched.fired_at, null);

    // 超出宽限在 dry-run 下也只是「本应标记错过」，状态不变
    const overdue = await h.registry.runDue({
      send: async () => assert.fail('dry-run 不应发送'),
      now: BASE + 31 * 60_000,
      dryRun: true,
    });
    assert.equal(overdue[0].action, 'would-miss');
    assert.equal(h.registry.get(row.id).status, ONCE_PENDING);
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] 并发触发同一条任务也只发送一次', async () => {
  const h = harness();
  try {
    h.registry.add({ at: BASE, text: '只许一次', now: BASE - 60_000 });
    let sends = 0;
    const send = async () => {
      sends += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const now = BASE + 5000;

    await Promise.all([
      h.registry.runDue({ send, resolveChatId: () => 'oc_admin', now }),
      h.registry.runDue({ send, resolveChatId: () => 'oc_admin', now }),
    ]);

    assert.equal(sends, 1, '数据库条件更新必须只让一个调用者抢到');
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] 重启时把发送中状态回收为已发送，不重复发', async () => {
  const h = harness();
  try {
    const row = h.registry.add({ at: BASE, text: '崩在发送中间', now: BASE - 60_000 });
    assert.equal(h.db.claimOnceTask(row.id, '测试：进入发送阶段'), true);

    await h.registry.runDue({
      send: async () => assert.fail('发送中的任务不应被再次处理'),
      resolveChatId: () => 'oc_admin',
      now: BASE + 5000,
    });

    const recovered = h.registry.recoverStale();
    assert.equal(recovered, 1);
    const after = h.registry.get(row.id);
    assert.equal(after.status, ONCE_FIRED);
    assert.match(after.note, /不重复发送/);
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] 没有投递会话时保持待触发，拿到会话后仍可发送', async () => {
  const h = harness();
  try {
    const row = h.registry.add({ at: BASE, text: '等人来', now: BASE - 60_000 });
    const first = await h.registry.runDue({
      send: async () => assert.fail('没有会话时不应发送'),
      resolveChatId: () => '',
      now: BASE + 5000,
    });
    assert.equal(first[0].action, 'no-chat');
    assert.equal(h.registry.get(row.id).status, ONCE_PENDING);

    const sent = [];
    const second = await h.registry.runDue({
      send: async (chatId, text) => sent.push({ chatId, text }),
      resolveChatId: () => 'oc_admin',
      now: BASE + 10_000,
    });
    assert.equal(second[0].action, 'sent');
    assert.deepEqual(sent, [{ chatId: 'oc_admin', text: '等人来' }]);
  } finally {
    h.cleanup();
  }
});

test('[REQ-022] CLI 能新增、列出并取消一次性任务', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-once-cli-'));
  const dbPath = path.join(dir, 'cli.db');
  const run = (...args) =>
    execFileSync(process.execPath, [CLI, ...args, '--db', dbPath], {
      encoding: 'utf8',
      env: { ...process.env, AGENT_DEBUG: '0' },
    });

  try {
    const added = run('add', '--at', '2026-12-09 16:00', '--text', 'CLI 建的提醒');
    assert.match(added, /已登记一次性任务 ([a-z0-9]{8})/);
    const id = added.match(/已登记一次性任务 ([a-z0-9]{8})/)[1];

    const listed = run('list');
    assert.match(listed, new RegExp(id));
    assert.match(listed, /待触发/);
    assert.match(listed, /CLI 建的提醒/);

    const canceled = run('cancel', id);
    assert.match(canceled, /已取消/);
    assert.match(run('list'), /没有待触发的一次性任务/);

    const dry = run('add', '--at', '2026-12-09 18:00', '--text', '只预演', '--dry-run');
    assert.match(dry, /\[dry-run\] 将新增/);
    assert.match(dry, /2026-12-09 18:00/);
    assert.match(run('list'), /没有待触发的一次性任务/, 'dry-run 不应写盘');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
