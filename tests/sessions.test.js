import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listGrokSessions,
  parseCliProcesses,
  listAllSessions,
  resolveSession,
  sessionLabel,
  parseGrokMarkdown,
  parseCodexRollout,
  parseClaudeJsonl,
  summarizeSession,
  sendToSession,
} from '../src/sessions.js';

/* ------------------------------ REQ-035 ------------------------------ */

test('[REQ-035] listGrokSessions 过滤死亡进程并按 session_id 去重且最新在前', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-sess-'));
  try {
    const file = path.join(dir, 'active_sessions.json');
    fs.writeFileSync(file, JSON.stringify([
      { session_id: 'dead-1', pid: 100, cwd: '/tmp/dead', opened_at: '2026-12-09T10:00:00Z' },
      { session_id: 'live-1', pid: 200, cwd: '/tmp/proj-a', opened_at: '2026-12-09T10:00:00Z' },
      { session_id: 'live-1', pid: 200, cwd: '/tmp/proj-a', opened_at: '2026-12-09T11:00:00Z' },
      { session_id: 'live-2', pid: 300, cwd: '/tmp/proj-b', opened_at: '2026-12-09T12:00:00Z' },
    ]));
    const alive = new Set([200, 300]);
    const list = listGrokSessions({
      file,
      pidAliveFn: (p) => alive.has(p),
      now: Date.parse('2026-12-09T12:30:00Z'),
    });
    assert.equal(list.length, 2);
    assert.equal(list[0].sessionId, 'live-2');
    assert.equal(list[0].kind, 'grok');
    assert.equal(list[0].ageMin, 30);
    assert.equal(list[1].sessionId, 'live-1');
    assert.equal(list[1].ageMin, 90);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('[REQ-035] parseCliProcesses 只识别交互式 claude/codex 进程，排除后台 daemon 与单次 print/exec', () => {
  const ps = [
    '  258 12:26:44 /Users/u/.codex/bin/codex app-server --managed-daemon',
    '16986 08:18:45 /Users/u/.vscode/extensions/codex app-server',
    '40001 00:05:10 /Users/u/.local/bin/claude -p hello --output-format json',
    '40002 00:02:00 /Users/u/.nvm/bin/codex exec --json hi',
    '50001 01:10:00 /Users/u/.local/bin/claude --model sonnet',
    '50002 00:15:30 /Users/u/.nvm/bin/codex -m gpt-5.3-codex',
  ].join('\n');
  const procs = parseCliProcesses(ps, 1_000_000_000);
  assert.deepEqual(
    procs.map((p) => ({ kind: p.kind, pid: p.pid })),
    [
      { kind: 'claude', pid: 50001 },
      { kind: 'codex', pid: 50002 },
    ],
  );
});

test('[REQ-035] listAllSessions 与 resolveSession 支持 id 前缀、目录片段、pid 及歧义候选', () => {
  const sessions = listAllSessions({
    dshList: () => [{ sessionId: 'dsh11111-aaaa', pid: 11, cwd: '/work/herdr', startedAt: 1000, ageMin: 5 }],
    grokList: () => [
      { sessionId: '2db2d573-bbbb', kind: 'grok', pid: 84582, cwd: '/work/deputy-agent', startedAt: 3000, ageMin: 1 },
      { sessionId: '77427365-cccc', kind: 'grok', pid: 68821, cwd: '/work/deputy-agent', startedAt: 2000, ageMin: 2 },
    ],
    cliList: () => [],
  });
  assert.equal(sessions.length, 3);
  assert.equal(sessions[0].sessionId, '2db2d573-bbbb');
  assert.match(sessionLabel(sessions[0]), /^\[grok\] 2db2d573/);

  assert.equal(resolveSession('2db2', sessions).session.sessionId, '2db2d573-bbbb');
  assert.equal(resolveSession('herdr', sessions).session.kind, 'dsh');
  assert.equal(resolveSession('68821', sessions).session.sessionId, '77427365-cccc');

  const ambig = resolveSession('deputy-agent', sessions);
  assert.match(ambig.error, /多个/);
  assert.equal(ambig.sessions.length, 2);
});

test('[REQ-035] 解析 grok Markdown、codex rollout 与 claude JSONL 转录并通过 summarizeSession 路由', () => {
  const grokMd = ['## User', '', 'check tests', '', '## Assistant', '', 'All green.'].join('\n');
  const g = parseGrokMarkdown(grokMd);
  assert.equal(g.turnCount, 1);
  assert.equal(g.lastUserText, 'check tests');
  assert.equal(g.lastAssistantText, 'All green.');

  const grokSum = summarizeSession(
    { sessionId: '2db2d573', kind: 'grok', cwd: '/work/repo' },
    { runSync: () => ({ status: 0, stdout: grokMd, stderr: '', error: null }) },
  );
  assert.equal(grokSum.lastAssistantText, 'All green.');

  const codexJsonl = [
    JSON.stringify({ timestamp: '2026-12-09T14:30:49Z', type: 'event_msg', payload: { type: 'user_message', message: 'ping' } }),
    JSON.stringify({ timestamp: '2026-12-09T14:30:50Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}' } }),
    JSON.stringify({ timestamp: '2026-12-09T14:30:53Z', type: 'event_msg', payload: { type: 'agent_message', message: 'pong' } }),
  ].join('\n');
  const cx = parseCodexRollout(codexJsonl);
  assert.equal(cx.lastUserText, 'ping');
  assert.equal(cx.lastAssistantText, 'pong');
  assert.equal(cx.recentTools[0].name, 'shell');

  const claudeJsonl = [
    JSON.stringify({ timestamp: '2026-12-09T14:00:00Z', type: 'user', message: { content: 'fix bug' } }),
    JSON.stringify({
      timestamp: '2026-12-09T14:01:00Z',
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Read', input: { path: 'a.js' } },
          { type: 'text', text: 'Fixed in a.js' },
        ],
      },
    }),
  ].join('\n');
  const cl = parseClaudeJsonl(claudeJsonl);
  assert.equal(cl.lastUserText, 'fix bug');
  assert.equal(cl.lastAssistantText, 'Fixed in a.js');
  assert.equal(cl.recentTools[0].name, 'Read');
});

test('[REQ-035] sendToSession 按类型路由到 grok resume 或 dsh 注入，拒绝无 sessionId 的合成进程', async () => {
  const calls = [];
  const res = await sendToSession(
    { sessionId: '2db2d573-bbbb', kind: 'grok', cwd: '/work/repo' },
    'run tests',
    {
      runCliImpl: async (opts) => {
        calls.push(opts);
        return { text: '155 passed', sessionId: opts.sessionId, usage: { tokensIn: 10, tokensOut: 5 } };
      },
    },
  );
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'resume');
  assert.equal(res.reply, '155 passed');
  assert.equal(calls[0].backend, 'grok');
  assert.equal(calls[0].sessionId, '2db2d573-bbbb');

  const synthetic = await sendToSession({ sessionId: 'claude-pid-999', kind: 'claude', synthetic: true }, 'hi');
  assert.equal(synthetic.ok, false);
  assert.match(synthetic.error, /sessionId/);
});
