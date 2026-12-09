import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createApprovalManager, describeToolAction, APPROVAL_APPROVED, APPROVAL_REJECTED } from '../src/approvals.js';
import { runTool, isSensitivePath, isReadOnlyCommand } from '../src/tools.js';

function tempHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-approvals-'));
  const db = createStore(path.join(dir, 'test.db'));
  const mgr = createApprovalManager(db, { ttlMs: 60_000 });
  return {
    db,
    mgr,
    dir,
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------ REQ-025 ------------------------------ */

test('[REQ-025] 写操作工具被代码层审批闸门拦截，未批准不会真正执行', async () => {
  const h = tempHarness();
  try {
    const target = path.join(h.dir, 'hello.txt');
    const res = await runTool(
      'write_file',
      { path: target, content: 'secret' },
      { chatId: 'oc_1', openId: 'ou_1', approvals: h.mgr, approvalGate: true, workspace: h.dir },
    );

    assert.equal(res.pendingApproval, true);
    assert.match(res.approvalId, /^[a-z0-9]{6}$/);
    assert.equal(fs.existsSync(target), false, '未审批前不能落盘');

    // Approve from wrong chat must fail
    const wrong = h.mgr.approve(res.approvalId, { chatId: 'oc_other' });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.reason, 'wrong-chat');

    // Approve from owning chat succeeds and allows execution with bypassApproval
    const ok = h.mgr.approve(res.approvalId, { chatId: 'oc_1', openId: 'ou_1' });
    assert.equal(ok.ok, true);
    assert.equal(ok.record.status, APPROVAL_APPROVED);

    const execRes = await runTool(ok.record.tool, ok.record.input, {
      chatId: 'oc_1',
      workspace: h.dir,
      bypassApproval: ['write_file'],
    });
    assert.equal(execRes.ok, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'secret');

    // Replay approval must fail
    const again = h.mgr.approve(res.approvalId, { chatId: 'oc_1', openId: 'ou_1' });
    assert.equal(again.ok, false);
    assert.equal(again.reason, 'not-pending');
  } finally {
    h.cleanup();
  }
});

test('[REQ-025] 只有发起人能在正确会话批准或拒绝审批单', (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  const rec = h.mgr.request({ chatId: 'oc_1', openId: 'ou_1', tool: 'spawn_agent', input: { task: 'hello' } });
  for (const resolve of [h.mgr.approve, h.mgr.reject]) {
    assert.deepEqual(resolve(rec.id), { ok: false, reason: 'wrong-chat' });
    assert.deepEqual(resolve(rec.id, { openId: 'ou_1' }), { ok: false, reason: 'wrong-chat' });
    assert.deepEqual(resolve(rec.id, { chatId: 'oc_1' }), { ok: false, reason: 'wrong-user' });
    assert.deepEqual(resolve(rec.id, { chatId: 'oc_1', openId: 'ou_2' }), { ok: false, reason: 'wrong-user' });
  }
  assert.equal(h.mgr.reject(rec.id, { chatId: 'oc_1', openId: 'ou_1' }).ok, true);
});

test('[REQ-025] 编号冲突时重试、无效 TTL 时回落到 15 分钟', (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  let lookups = 0;
  let attemptedInserts = 0;
  const mgr = createApprovalManager({
    ...h.db,
    getApproval: (id) => ++lookups === 1 ? { id } : h.db.getApproval(id),
    createApproval: (input) => {
      if (++attemptedInserts === 1) throw new Error('UNIQUE constraint failed: approvals.id');
      return h.db.createApproval(input);
    },
  }, { ttlMs: () => -1 });
  const rec = mgr.request({ chatId: 'oc_1', tool: 'spawn_agent', now: 1000 });
  assert.equal(lookups, 3);
  assert.equal(attemptedInserts, 2);
  assert.equal(rec.expires_at, 1000 + 15 * 60_000);
  assert.equal(mgr.expireStale(rec.expires_at), 1);
});

test('[REQ-025] 审批支持拒绝与超时过期', () => {
  const h = tempHarness();
  try {
    const a = h.mgr.request({ chatId: 'oc_1', tool: 'agent_send', input: { session: 'herdr', instruction: 'hi' }, now: 1000 });
    const rej = h.mgr.reject(a.id, { chatId: 'oc_1', now: 2000 });
    assert.equal(rej.ok, true);
    assert.equal(rej.record.status, APPROVAL_REJECTED);

    const b = h.mgr.request({ chatId: 'oc_1', tool: 'jira_add_comment', input: { issue_key: 'X-1', body: 'hi' }, now: 1000 });
    const exp = h.mgr.approve(b.id, { chatId: 'oc_1', now: 1000 + 60_001 });
    assert.equal(exp.ok, false);
    assert.equal(exp.reason, 'expired');
  } finally {
    h.cleanup();
  }
});

test('[REQ-025] 敏感凭证路径被读写防护拦截', async () => {
  assert.equal(isSensitivePath('/tmp/project/.env'), true);
  assert.equal(isSensitivePath('/tmp/project/.env.production'), true);
  assert.equal(isSensitivePath(path.join(os.homedir(), '.dsh/.credentials.yaml')), true);
  assert.equal(isSensitivePath(path.join(os.homedir(), '.ssh/id_ed25519')), true);
  assert.equal(isSensitivePath('/tmp/project/.env.example'), false);
  assert.equal(isSensitivePath('/tmp/project/src/index.js'), false);

  const readRes = await runTool('read_file', { path: '/tmp/project/.env' }, { workspace: '/tmp/project' });
  assert.match(readRes.error, /敏感凭证/);
});

test('[REQ-025] 大写敏感路径与符号链接（包括尚不存在的目标）不可读写或列目录', async (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  fs.writeFileSync(path.join(h.dir, '.ENV'), 'token');
  fs.mkdirSync(path.join(h.dir, '.SSH'));
  fs.symlinkSync('.ENV', path.join(h.dir, 'alias'));
  fs.symlinkSync('.SSH', path.join(h.dir, 'keys'));
  fs.symlinkSync('.ENV.local', path.join(h.dir, 'future'));
  const ctx = { chatId: 'oc_1', approvals: h.mgr, approvalGate: true, workspace: h.dir };
  assert.match((await runTool('read_file', { path: 'alias' }, ctx)).error, /敏感凭证/);
  assert.match((await runTool('list_dir', { path: 'keys' }, ctx)).error, /敏感目录/);
  for (const ref of ['.ENV', 'alias', 'keys/new', 'future']) {
    assert.match((await runTool('write_file', { path: ref, content: 'blocked' }, ctx)).error, /敏感凭证/);
  }
  assert.equal(h.mgr.listPending('oc_1').length, 0);
  assert.equal(fs.readFileSync(path.join(h.dir, '.ENV'), 'utf8'), 'token');
  assert.equal(fs.existsSync(path.join(h.dir, '.ENV.local')), false);
});

test('[REQ-025] 跨会话发消息和派活需审批，按工具绕过或豁免不扩散', async (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  const sent = [];
  const ctx = {
    chatId: 'oc_1', openId: 'ou_1', approvals: h.mgr, approvalGate: true, approvalExemptTools: [],
    sendText: async (target, text) => { sent.push({ target, text }); return ['m1']; },
  };
  assert.equal((await runTool('send_message', { text: 'progress' }, ctx)).ok, true);
  const cross = await runTool('send_message', { chat_id: 'oc_2', text: 'payload' }, {
    ...ctx, bypassApproval: ['write_file'],
  });
  assert.equal(cross.pendingApproval, true);
  assert.equal(sent.at(-1).target, 'oc_1');
  assert.match(sent.at(-1).text, /oc_2[\s\S]+payload/);
  assert.match(sent.at(-1).text, new RegExp(`/approve ${cross.approvalId}`));
  assert.match(sent.at(-1).text, new RegExp(`/reject ${cross.approvalId}`));
  assert.equal((await runTool('spawn_agent', { task: 'produce a report' }, ctx)).pendingApproval, true);
  assert.equal((await runTool('send_message', { chat_id: 'oc_2', text: 'exempted' }, {
    ...ctx, approvalExemptTools: ['send_message'],
  })).ok, true);
  assert.deepEqual(sent.at(-1), { target: 'oc_2', text: 'exempted' });
  assert.equal((await runTool('spawn_agent', { task: 'not allowed' }, { ...ctx, allowedTools: ['now'] })).isError, true);
  assert.equal(h.mgr.listPending('oc_1').length, 2);
});

test('[REQ-025] shell 只读判断拒绝写入、敏感路径和任意 shell 表达式', async (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  for (const command of [
    'ls -la && git status --short', "rg 'a|b' src | wc -l", 'pwd 2>/dev/null; echo ok 2>&1', 'find . -name "*.js"',
  ]) assert.equal(isReadOnlyCommand(command, h.dir), true, command);
  for (const command of [
    '', 'cat x > y', 'wc < x', 'cat `date`', 'echo $(date)', 'cat <(pwd)', 'pwd\nls', 'pwd\rls', 'X=1 date',
    'git push', 'git diff --output=copy.txt', 'find . -exec true {} \\;', 'find . -delete', "find . '-fprint' out",
    'cat .ENV', 'ls .ssh', 'rg pattern .credentials.yaml', 'stat .aws/credentials', 'ls |', 'uniq input output',
    'sort -o out in', 'date -s 2026-01-01', 'touch new.txt',
  ]) assert.equal(isReadOnlyCommand(command, h.dir), false, command);
  const ctx = { chatId: 'oc_1', approvals: h.mgr, approvalGate: true, workspace: h.dir, approvalExemptTools: [] };
  assert.equal((await runTool('bash', { command: 'echo hello' }, ctx)).stdout, 'hello\n');
  assert.equal((await runTool('bash', { command: 'echo hi > new.txt' }, ctx)).pendingApproval, true);
  assert.equal(fs.existsSync(path.join(h.dir, 'new.txt')), false);
});

test('[REQ-025] 文件审批固定绝对路径与内容基线，等长替换也使审批失效', async (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  const target = path.join(h.dir, 'hello.txt');
  fs.writeFileSync(target, 'before');
  const ctx = { chatId: 'oc_1', approvals: h.mgr, approvalGate: true, workspace: h.dir };
  const pending = await runTool('write_file', { path: 'hello.txt', content: 'approved\nbody' }, ctx);
  const { record } = h.mgr.approve(pending.approvalId, { chatId: 'oc_1' });
  assert.equal(record.input.path, target);
  assert.equal(record.input._baseline.bytes, 6);
  assert.match(describeToolAction('write_file', record.input), /6 字节 → 新内容：13 字节，2 行/);
  fs.writeFileSync(target, 'edited');
  const verdict = await runTool(record.tool, record.input, { ...ctx, bypassApproval: ['write_file'] });
  assert.deepEqual(verdict, { ok: false, error: '文件在发起审批后已变化，请重新发起' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'edited');
});

test('[REQ-025] 无法解析的 agent_send 不建单，审批后目标已消失时不注入', async (t) => {
  const h = tempHarness();
  t.after(h.cleanup);
  const ctx = { chatId: 'oc_1', approvals: h.mgr, approvalGate: true, approvalExemptTools: [] };
  const input = { session: 'no-such-session-deputy-approval-test', instruction: 'produce a report' };
  assert.match((await runTool('agent_send', input, ctx)).error, /没有|找不到/);
  assert.equal(h.mgr.listPending('oc_1').length, 0);
  const gone = await runTool('agent_send', { ...input, _target: { label: 'Closed' } }, { ...ctx, bypassApproval: ['agent_send'] });
  assert.match(gone.error, /目标会话已经结束/);
});
