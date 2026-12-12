import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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
  findDescendantPids, detectSessionKind, readGrokSessionState, readSessionCompletion, readSessionTranscript,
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

test('[REQ-037] missing target IDs cannot start a fresh CLI session', async () => {
  const result = await sendToSession({ kind: 'grok' }, 'continue', {
    runCliImpl: async () => assert.fail('must not launch a CLI without a target'),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /sessionId/);
});

test('[REQ-037] a locked session is reported without retrying in a different session', async () => {
  for (const kind of ['grok', 'claude']) {
    const calls = [];
    const session = { sessionId: '5ed4c32b-1cdd', kind, cwd: '/work/repo' };
    const locked = new Error(`session is open in another ${kind} process`);
    await assert.rejects(sendToSession(session, 'continue', {
      runCliImpl: async (opts) => {
        calls.push(opts);
        throw locked;
      },
    }), locked);
    assert.deepEqual(calls, [{ backend: kind, prompt: 'continue', cwd: session.cwd, sessionId: session.sessionId }]);
  }
});

test('[REQ-037] an unexpected session ID cannot replace the original follow-up target', async () => {
  const result = await sendToSession({ kind: 'grok', sessionId: 'original' }, 'continue', {
    runCliImpl: async () => ({ text: 'done', sessionId: 'other' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /会话 ID/);
});

function sessionFiles(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-completion-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { grokSessionsDir: path.join(dir, 'grok'), claudeProjectsDir: path.join(dir, 'claude'), codexSessionsDir: path.join(dir, 'codex') };
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const jsonl = (file, events) => write(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n{');
  return { dir, opts, write, jsonl };
}

const conclusion = [
  '## 推荐做法', '', '先运行测试。', '', '## 两个限制', '', '仅供参考。',
  '', '## Tools', '', '这里是正文。', '', '```markdown', '', '## User', '', '```',
  '', '~~~', '', '## Tools', '', '- Read: example in a code block', '~~~',
].join('\n');
const toolsSection = "## Tools\n\n- Read: notes.md\n- Execute: python <<'PY'\nprint('test')\nPY";
const grokMarkdown = `## User\n\n问题\n\n## Assistant\n\n检查中\n\n${toolsSection}\n\n## Assistant\n\n${conclusion}`;

test('[REQ-035] Grok exporter sections exclude tool calls but preserve assistant headings and fenced examples', () => {
  const parsed = parseGrokMarkdown(grokMarkdown);
  assert.deepEqual(parsed.turns.map((t) => t.role), ['user', 'assistant', 'tools', 'assistant']);
  assert.equal(parsed.userCount, 1);
  assert.equal(parsed.turnCount, 2);
  assert.equal(parsed.lastSectionRole, 'assistant');
  assert.equal(parsed.lastAssistantText, conclusion);
  assert.equal(parseGrokMarkdown('## Assistant\n\n```\nunfinished\n\n## User\n\nnext').lastUserText, 'next');
  assert.equal(parseGrokMarkdown('## Assistant\n\ntext\n## User\n\n## User\nnot a section').userCount, 0);
});

test('[REQ-033] Grok waits for a recorded turn and a flushed export, then returns only the real reply', (t) => {
  const { opts, write } = sessionFiles(t);
  const time = Date.parse('2025-01-01T12:00:00Z'), iso = new Date(time).toISOString();
  const dir = path.join(opts.grokSessionsDir, 'g1');
  const usage = (text) => write(path.join(dir, 'usage.json'), text);
  const meta = (ms) => write(path.join(dir, 'meta.json'), JSON.stringify({ updatedAtMs: ms }));
  let exported = 0, stdout = grokMarkdown, status = 0;
  const check = (extra = {}) => readSessionCompletion('g1', { ...opts, kind: 'grok', sinceMs: time - 1000, now: time + 1,
    grokBin: 'fake-grok', runSync: (bin, argv, args) => {
      exported++; assert.equal(bin, 'fake-grok'); assert.deepEqual(argv, ['export', 'g1']);
      assert.equal(args.timeout, 10_000); return { status, stdout, stderr: 'export failed' };
    }, ...extra });
  const empty = { turnEnd: null, reply: '' }, pending = { ...empty, pending: true };
  assert.deepEqual(check(), empty);
  usage('{'); assert.deepEqual(check(), empty);
  usage(JSON.stringify({ turns: [{ turnNumber: 1 }] })); assert.deepEqual(check(), empty);
  const completedUsage = (n) => usage(JSON.stringify({ updatedAt: iso, turns: [{ turnNumber: n, endedAt: iso }] }));
  completedUsage(2); meta(time - 1);
  assert.deepEqual(readGrokSessionState('g1', opts), { turns: [{ turnNumber: 2, endedAt: iso }], usageUpdatedAtMs: time, metaUpdatedAtMs: time - 1 });
  assert.deepEqual(check({ sinceMs: time + 1 }), empty);
  assert.deepEqual(check(), pending); assert.equal(exported, 0);
  meta(time); assert.deepEqual(check(), pending); // Still only one exported user prompt.
  completedUsage(1); stdout = `## User\n\n问题\n\n${toolsSection}`;
  assert.deepEqual(check(), pending);
  assert.deepEqual(check({ now: time + 60_000 }), { turnEnd: { time, turn: 1, data: { reason: { kind: 'reply-unavailable' } } }, reply: '' });
  status = 1; assert.deepEqual(check(), pending);
  assert.deepEqual(check({ now: time + 60_000 }), { ...empty, error: 'export failed' });
  stdout = grokMarkdown; status = 0;
  assert.equal(check().turnEnd.time, time); assert.equal(check().reply, conclusion);
});

test('[REQ-033] session kind uses local evidence; launcher PID discovery includes grandchildren in BFS order', (t) => {
  const { opts, write } = sessionFiles(t);
  write(path.join(opts.grokSessionsDir, 'g', 'meta.json'), '{}');
  write(path.join(opts.claudeProjectsDir, '-tmp', 'c.jsonl'), '');
  write(path.join(opts.codexSessionsDir, '2025', 'rollout-date-x.jsonl'), '');
  for (const [id, kind] of [['g', 'grok'], ['c', 'claude'], ['x', 'codex'], ['missing', null]]) assert.equal(detectSessionKind(id, opts), kind);
  assert.deepEqual(readSessionCompletion('missing', opts), { turnEnd: null, reply: '' });
  assert.deepEqual(readSessionTranscript('missing', opts), { reply: '' });
  assert.deepEqual(readSessionCompletion('session', { kind: 'dsh', sinceMs: 42, dshCompletionFn: (...args) => args }), ['session', { sinceMs: 42 }]);
  let calls = 0;
  assert.deepEqual(findDescendantPids(89317, { runSync: (bin, args) => {
    calls++; assert.equal(bin, 'ps'); assert.deepEqual(args, ['-ax', '-o', 'pid=,ppid=']);
    return { status: 0, stdout: '89325 89321\n 89321 89317\n 100 1\n' };
  } }), [89317, 89321, 89325]);
  assert.equal(calls, 1);
  assert.deepEqual(findDescendantPids(89317, { runSync: () => ({ status: 1 }) }), [89317]);
});

test('[REQ-033] Codex links only one recent interactive rollout for the cwd (including large session_meta lines)', (t) => {
  const { opts, jsonl } = sessionFiles(t);
  const now = Date.parse('2025-02-02T00:00:00Z');
  const write = (id, age, originator, cwd = '/repo') => jsonl(path.join(opts.codexSessionsDir, `${id}.jsonl`), [{
    type: 'session_meta', payload: { id, timestamp: new Date(now - age).toISOString(), originator, cwd, instructions: 'x'.repeat(9000) },
  }]);
  const list = () => listAllSessions({ ...opts, now, sinceMs: now - 5000, grokList: () => [], dshList: () => [],
    runSync: (bin) => {
      assert.ok(['ps', 'lsof'].includes(bin));
      return { status: 0, stdout: bin === 'ps' ? '42 00:01 /bin/codex' : 'n/repo' };
    } });
  write('old', 5001, 'tui'); write('exec', 5, 'codex_Exec'); write('other', 5, 'tui', '/elsewhere');
  assert.equal(list()[0].synthetic, true);
  write('one', 5000, 'tui'); assert.equal(list()[0].sessionId, 'one');
  write('two', 10, 'tui'); assert.equal(list()[0].synthetic, true);
});

test('[REQ-033] Codex task_complete is timestamp-filtered; unfinished agent_message can only be salvaged', (t) => {
  const { opts, jsonl } = sessionFiles(t);
  const file = path.join(opts.codexSessionsDir, 'rollout-date-abc.jsonl');
  const event = (type, payload, timestamp) => ({ timestamp, type: 'event_msg', payload: { type, ...payload } });
  const messages = [event('agent_message', { message: 'partial' })];
  const check = (sinceMs) => readSessionCompletion('abc', { ...opts, sinceMs });
  jsonl(file, messages);
  assert.deepEqual(check(0), { transcriptFile: file, turnEnd: null, reply: '' });
  assert.equal(readSessionTranscript('abc', opts).reply, 'partial');
  messages.push(event('task_complete', { completed_at: 20 }));
  jsonl(file, messages); assert.equal(check(20_000).reply, 'partial');
  messages.push(event('task_complete', { last_agent_message: '  final  ' }, new Date(30_000).toISOString()));
  jsonl(file, messages); assert.equal(check(20_001).reply, 'final');
  assert.equal(check(20_001).turnEnd.time, 30_000);
  assert.equal(check(30_001).turnEnd, null);
});

test('[REQ-033] Claude joins message blocks, ignores sidechains and tool results, and distinguishes API errors', (t) => {
  const { opts, jsonl } = sessionFiles(t);
  const file = path.join(opts.claudeProjectsDir, '-repo', 'abc.jsonl');
  const event = (id, content, stop_reason, extra = {}) => ({
    type: 'assistant', timestamp: new Date(1000).toISOString(), message: { id, content, stop_reason }, ...extra,
  });
  const lines = [event('old', 'previous turn'), { type: 'user', message: { content: 'new prompt' } },
    event('reply', [{ type: 'text', text: 'first' }]), { type: 'user', message: { content: [{ type: 'tool_result' }] } },
    event('reply', [{ type: 'text', text: 'second' }], 'end_turn'),
    event('side', 'ignore', 'end_turn', { isSidechain: true })];
  const check = (sinceMs = 0) => readSessionCompletion('abc', { ...opts, sinceMs });
  jsonl(file, lines); assert.equal(check().reply, 'first\nsecond');
  assert.equal(check().turnEnd.data.reason.kind, 'completed'); assert.equal(check(1001).turnEnd, null);
  lines.push(event('stop', [], 'end_turn')); jsonl(file, lines);
  assert.equal(check().reply, 'first\nsecond');
  lines.push({ type: 'user', message: { content: 'another prompt' } }, event('err', [], null, { isApiErrorMessage: true }));
  jsonl(file, lines); assert.equal(check().reply, ''); assert.equal(check().turnEnd.data.reason.kind, 'error');
  lines.push(event('err', 'API failed', null, { isApiErrorMessage: true })); jsonl(file, lines);
  assert.equal(check().reply, 'API failed');
});

function checkReplay(opts, firstReply, secondReply) {
  const read = (sinceMs, first) => readSessionCompletion('abc', { ...opts, sinceMs, first });
  const result = (completion) => [completion.turnEnd?.time, completion.reply];
  assert.deepEqual(result(read(1000, true)), [1000, firstReply]);
  assert.deepEqual(result(read(1001, true)), [2000, secondReply]);
  assert.deepEqual(result(read(2001, true)), [undefined, '']);
  assert.deepEqual(result(read(1000)), [2000, secondReply]);
}

test('[REQ-048] Markdown-only Grok sessions ignore child accounting when determining progress and completion', t => {
  const { opts, write } = sessionFiles(t);
  write(path.join(opts.grokSessionsDir, 'abc', 'usage.json'), JSON.stringify({ turns: [
    { turnNumber: 1, endedAt: new Date(1000).toISOString() },
    { turnNumber: 2, turnId: 'usage:child', endedAt: new Date(2000).toISOString() },
  ] }));
  const stdout = `${grokMarkdown}\n\n## User\n\nsecond\n\n## Assistant\n\nstill working`;
  const settings = { ...opts, kind: 'grok', sinceMs: 1001, runSync: () => ({ status: 0, stdout }) };
  assert.equal(readSessionCompletion('abc', settings).turnEnd, null);
  assert.equal(summarizeSession({ kind: 'grok', sessionId: 'abc' }, settings).currentProgress, 'still working');
});

test('[REQ-043] Grok replays the final assistant section of each recorded prompt, excluding tools and the next turn', (t) => {
  const { opts, write } = sessionFiles(t);
  const usage = path.join(opts.grokSessionsDir, 'abc', 'usage.json');
  const turns = [1, 2].map(n => ({ turnNumber: n, endedAt: new Date(1000 * n).toISOString() }));
  write(usage, JSON.stringify({ turns }));
  const done = `${grokMarkdown}\n\n## User\n\nsecond\n\n## Assistant\n\nreply 2`;
  let stdout = `${done}\n\n## User\n\nthird`;
  const settings = { ...opts, kind: 'grok', now: 2010, runSync: () => ({ status: 0, stdout }) };
  const summary = () => summarizeSession({ sessionId: 'abc', kind: 'grok' }, settings);
  checkReplay(settings, conclusion, 'reply 2');
  assert.equal(summary().currentProgress, undefined);
  assert.equal(readSessionTranscript('abc', settings).reply, '');
  stdout += '\n\n## Assistant\n\nchecking';
  checkReplay(settings, conclusion, 'reply 2');
  assert.equal(summary().currentProgress, 'checking');
  stdout += `\n\n${toolsSection}`;
  assert.equal(summary().currentProgress, undefined);
  checkReplay(settings, conclusion, 'reply 2');
  stdout = done;
  assert.equal(summary().currentProgress, undefined);
  stdout = `${grokMarkdown}\n\n## User\n\nsecond\n\n${toolsSection}`;
  assert.equal(readSessionCompletion('abc', { ...settings, first: true, sinceMs: 1001 }).pending, true);
  assert.equal(readSessionCompletion('abc', { ...settings, first: true, sinceMs: 1001, now: 62000 }).reply, '');
  stdout = done;
  write(usage, JSON.stringify({ turns: [turns[1]] }));
  assert.equal(summary().currentProgress, undefined, 'a partial usage history still ends at turn 2');
  stdout = grokMarkdown;
  write(usage, '{');
  assert.equal(summary().currentProgress, undefined, 'a partial write is not an open first turn');
  fs.unlinkSync(usage);
  assert.equal(summary().currentProgress, conclusion, 'usage is absent until the first turn completes');
});

test('[REQ-043] Claude replays complete message blocks across turns and only reports progress for an open prompt', (t) => {
  const { opts, jsonl } = sessionFiles(t);
  const transcriptFile = path.join(opts.claudeProjectsDir, '-tmp', 'abc.jsonl');
  const session = { kind: 'claude', sessionId: 'abc', transcriptFile };
  const user = content => ({ type: 'user', message: { content } });
  const assistant = (id, content, end) => ({ type: 'assistant', timestamp: new Date(end ?? 0).toISOString(),
    message: { id, content, stop_reason: end ? 'end_turn' : null } });
  const events = [user('first'), assistant('a', 'one'), assistant('a', 'two', 1000),
    user('second'), assistant('b', 'done', 2000), user('third')];
  jsonl(transcriptFile, events);
  checkReplay(session, 'one\ntwo', 'done');
  assert.equal(summarizeSession(session).currentProgress, undefined);
  events.push(assistant('c', 'thinking'), user([{ type: 'tool_result', content: 'private' }]),
    { ...assistant('side', 'hidden', 3000), isSidechain: true });
  jsonl(transcriptFile, events);
  assert.equal(summarizeSession(session).currentProgress, 'thinking');
  jsonl(transcriptFile, [...events, assistant('d', 'final', 3000)]);
  assert.equal(summarizeSession(session).currentProgress, undefined);
});

test('[REQ-043] Codex replays task_complete with its own fallback and only shows unfinished assistant text', (t) => {
  const { opts, jsonl } = sessionFiles(t);
  const transcriptFile = path.join(opts.codexSessionsDir, 'rollout-abc.jsonl');
  const session = { kind: 'codex', sessionId: 'abc', transcriptFile };
  const event = (type, message, extra) => ({ type: 'event_msg', payload: { type, message, ...extra } });
  const events = [event('user_message', 'first'), event('agent_message', 'one'),
    event('task_complete', null, { completed_at: 1 }), event('user_message', 'second'),
    { type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(1024 * 1024) } },
    event('task_complete', null, { completed_at: 2, last_agent_message: 'two' })];
  jsonl(transcriptFile, events);
  checkReplay(session, 'one', 'two');
  assert.equal(summarizeSession(session).currentProgress, undefined);
  events.push(event('user_message', 'third'), event('agent_message', 'checking'));
  jsonl(transcriptFile, events);
  assert.equal(summarizeSession(session).currentProgress, 'checking');
  jsonl(transcriptFile, [...events, event('turn_aborted')]);
  assert.equal(summarizeSession(session).currentProgress, undefined);
});

test('[REQ-043] dsh replays independent zstd frames and does not report completed text as progress', (t) => {
  const { dir, write } = sessionFiles(t);
  const transcriptFile = path.join(dir, 'dsh', 'session.v4.jsonl.zstd');
  const session = { kind: 'dsh', sessionId: 'abc', transcriptFile };
  const frames = [];
  const append = (turn, type, text) => {
    const event = { type, seq: frames.length + 1, time: turn * 1000,
      data: { turn, message: { content: [{ type: 'text', text }] } } };
    frames.push(zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)));
  };
  for (const turn of [1, 2]) {
    append(turn, 'user/message', 'prompt');
    if (turn === 2) for (let i = 0; i < 64; i++) append(turn, 'tool/call', 'private');
    append(turn, 'assistant/message', `answer ${turn}`);
    append(turn, 'turn/end');
  }
  write(transcriptFile, Buffer.concat(frames));
  checkReplay(session, 'answer 1', 'answer 2');
  assert.equal(summarizeSession(session).currentProgress, undefined);
  append(3, 'user/message', 'next');
  write(transcriptFile, Buffer.concat(frames));
  assert.equal(summarizeSession(session).currentProgress, undefined);
  append(3, 'assistant/message', 'working');
  write(transcriptFile, Buffer.concat(frames));
  assert.equal(summarizeSession(session).currentProgress, 'working');
});
