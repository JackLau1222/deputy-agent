import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { discoverLive, sendLive } from '../src/live.js';
import { listAgentsAsync, mapAgents, mapPanePid, promptAgentAsync, writableSessionId } from '../src/herdr.js';
import { launchHerdr } from '../scripts/spawn-agent.mjs';

const local = { sessionId: 'original', kind: 'grok', pid: 101, cwd: '/repo', startedAt: 123 };
const pane = { paneId: 'w1:p1', terminalId: 'term-1', agent: 'grok', status: 'idle', cwd: '/repo', name: '' };
const target = { ...local, ...pane, synthetic: false };
const text = "--help ' $HOME `pwd`\n  second line  ";

test('[REQ-038] Herdr preserves terminal, native id and name; never picks first of several foreground PIDs', () => {
  const { agents: [agent] } = mapAgents({ result: { agents: [{
    pane_id: 'w1:p1', agent: 'Grok', terminal_id: 'term-1', agent_session_id: 'original',
    agent_name: 'worker', agent_status: 'idle',
  }] } });
  assert.equal(agent.terminalId, 'term-1');
  assert.equal(agent.nativeId, 'original');
  assert.equal(agent.name, 'worker');
  const info = mapPanePid({ result: { process_info: { foreground_processes: [{ pid: 101 }, { pid: 102 }] } } });
  assert.ok(info.error);
  assert.equal(info.pid, undefined);
});

function inventory(sessions = [local], agents = [pane], info = { pid: 101 }) {
  return discoverLive({ listSessions: () => sessions, listAgents: async () => ({ agents }),
    panePid: async () => info, fileId: async () => null });
}

function row(agent, value, overrides = {}) {
  return { pane_id: pane.paneId, terminal_id: pane.terminalId, agent, agent_status: 'idle',
    agent_session: value ? { agent, kind: 'id', value, source: 'hook' } : null, ...overrides };
}

function listed(agent, panes) {
  return listAgentsAsync(async args => {
    if (args.join(' ') === 'agent list') return { json: { result: { agents: [agent] } } };
    assert.deepEqual(args, ['pane', 'list']);
    return panes ? { json: { result: { panes } } } : { error: 'offline' };
  });
}

test('[REQ-038] pane hook replaces a cwd guess on the same PID and drops its transcript', async () => {
  for (const kind of ['codex', 'claude']) {
    const guess = { ...local, kind, transcriptFile: '/repo/original.jsonl' };
    const { agents } = await listed(row(kind), [row(kind, 'actual')]);
    const { sessions } = await inventory([guess], agents);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].pid, local.pid);
    assert.equal(sessions[0].sessionId, 'actual');
    assert.equal(sessions[0].nativeId, 'actual');
    assert.equal(sessions[0].transcriptFile, undefined);
    assert.equal(sessions[0].synthetic, false);
    const changed = await listed(row(kind), [row(kind, 'changed')]);
    const result = await sendLive(sessions[0], text, {
      discover: () => inventory([guess], changed.agents), prompt: async () => assert.fail('session switched'),
    });
    assert.equal(result.ok, false);
  }
});

test('[REQ-038] foreground identity survives local cwd deduplication and supports native-only agents', async () => {
  for (const agent of ['claude', 'codex', 'gemini']) {
    const { agents } = await listed(row(agent, 'actual'), [row(agent)]);
    const { sessions } = await inventory([], agents, { pid: 101, name: agent });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, 'actual');
    assert.equal(sessions[0].synthetic, false);
    for (const info of [{ pid: 101, name: 'zsh' }, { pid: 101 }, { error: 'gone' }]) {
      const missing = await inventory([], agents, info);
      assert.ok(missing.sessions.find(s => s.paneId).synthetic);
    }
  }
  const { agents } = await listed(row('claude'), [row('claude', local.sessionId)]);
  const wrongPid = { ...local, kind: 'claude', pid: 202, transcriptFile: '/repo/original.jsonl' };
  const { sessions } = await inventory([wrongPid], agents, { pid: 101, name: 'claude' });
  assert.deepEqual(sessions.filter(s => s.sessionId === local.sessionId).map(s => s.pid), [101]);
  assert.equal(sessions.find(s => s.pid === 202)?.transcriptFile, undefined);
});

test('[REQ-038] malformed, contradictory or unavailable Herdr identity never falls back to a guess', async () => {
  const claude = { ...local, kind: 'claude' };
  const current = row('claude', 'original');
  assert.equal((await listed(current, null)).error, 'offline');
  for (const panes of [[], [current, current], [row('claude', 'changed')], [row('codex', 'original')],
    [{ ...current, terminal_id: 'other' }], [{ ...current, agent_status: 'blocked' }],
    ...[{ agent: 'codex' }, { kind: 'invalid' }, { value: '../original' }, { kind: 'path', value: '/tmp/original.jsonl' }]
      .map(fields => [{ ...current, agent_session: { ...current.agent_session, ...fields } }])]) {
    const { agents } = await listed(current, panes);
    const { sessions } = await inventory([claude], agents, { pid: 101, argv: ['claude', '--session-id', 'original'] });
    assert.equal(sessions.some(s => s.paneId && !s.synthetic && s.status === 'idle'), false);
  }
  const info = { pane_id: 'elsewhere', foreground_processes: [{ pid: 101, name: 'claude' }] };
  assert.ok(mapPanePid({ result: { process_info: info } }, null, pane.paneId).error);
});

test('[REQ-038] path references and writable file descriptors require one canonical CLI transcript', async () => {
  const id = '019454ff-7777-7000-8000-924fe76bec29';
  for (const [kind, file] of [
    ['codex', `${os.homedir()}/.codex/sessions/2026/12/12/rollout-2026-12-12T11-30-54-${id}.jsonl`],
    ['claude', `${os.homedir()}/.claude/projects/-repo/${id}.jsonl`],
  ]) {
    const hook = { agent: kind, source: 'hook', kind: 'path', value: file };
    const { agents } = await listed(row(kind), [row(kind, null, { agent_session: hook })]);
    assert.equal(agents[0].nativeId, id);
    const open = `p101\nf8\naw\nn${file}\n`;
    const read = stdout => writableSessionId(kind, 101, async () => ({ stdout }));
    assert.equal(await read(open), id);
    assert.equal(await read(open.replace('aw', 'ar')), null);
    assert.equal(await read(open.replace('p101', 'p102')), null);
    assert.equal(await read(open + open.replace(id, id.replace('7777', '8888'))), null);
    const { sessions } = await discoverLive({
      listSessions: () => [{ ...local, kind, transcriptFile: '/wrong' }],
      listAgents: () => ({ agents: [{ ...pane, agent: kind }] }),
      panePid: () => ({ pid: 101 }), fileId: () => read(open),
    });
    assert.equal(sessions[0].sessionId, id);
    assert.equal(sessions[0].transcriptFile, undefined);
  }
});

test('[REQ-038] manual Grok joins by foreground PID, keeps local sessions and unmatched panes', async () => {
  const other = { ...local, pid: 202, sessionId: 'other' };
  const { sessions } = await inventory([local, other]);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].sessionId, local.sessionId);
  assert.equal(sessions[0].paneId, pane.paneId);
  assert.equal(sessions[0].terminalId, pane.terminalId);
  assert.equal(sessions[0].status, 'idle');
  assert.equal(sessions[0].startedAt, 123);
  assert.equal(sessions[1].paneId, undefined);
  const unmatched = await inventory([other]);
  assert.equal(unmatched.sessions.length, 2);
  assert.ok(unmatched.sessions.find(s => s.paneId)?.synthetic);
  const offline = await discoverLive({ listSessions: () => [local], listAgents: async () => ({ error: 'offline' }) });
  assert.equal(offline.error, 'offline');
  assert.deepEqual(offline.sessions, [local]);
});

test('[REQ-038] registered Grok uses argv0 even when Darwin truncates its real executable name', async () => {
  const { sessions } = await inventory([local], [pane], { pid: 101, name: 'agent-host-2.0.', argv: ['grok'] });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, local.sessionId);
  assert.equal(sessions[0].synthetic, false);
  assert.equal(sessions[0].paneId, pane.paneId);
});

test('[REQ-038] no guessing by cwd, ambiguous PID, conflicting native ID, kind or terminal', async () => {
  const duplicate = { ...local, sessionId: 'different' };
  for (const result of await Promise.all([
    inventory([local, duplicate]),
    inventory([local], [{ ...pane, nativeId: 'different' }]),
    inventory([local], [{ ...pane, agent: 'claude' }]),
    inventory([local], [pane], { pid: 101, terminalId: 'changed' }),
    inventory([local], [pane, pane]),
    inventory([local], [pane, { ...pane, paneId: 'w1:p2' }]),
    inventory([local], [pane], { error: 'gone' }),
  ])) {
    assert.equal(result.sessions.some(s => s.paneId && !s.synthetic), false);
  }
  const result = await inventory([local, duplicate], [{ ...pane, nativeId: local.sessionId }]);
  assert.equal(result.sessions.find(s => s.paneId)?.sessionId, local.sessionId);
});

test('[REQ-038] a cwd-only CLI match cannot authorize a send, but a pinned CLI can identify itself', async () => {
  const claude = { ...local, kind: 'claude' };
  const panes = [{ ...pane, agent: 'claude' }];
  const unknown = await inventory([claude], panes, { pid: 101, argv: ['claude', '--', '-r', 'original'] });
  assert.ok(unknown.sessions.find(s => s.paneId).synthetic);
  assert.ok(unknown.sessions.every(s => s.synthetic), 'task tracking must not link the cwd guess through the PID');
  const pidOnly = { ...claude, sessionId: 'claude-pid-101', synthetic: true };
  const known = await inventory([pidOnly], panes, { pid: 101, argv: ['claude', '--session-id', 'original'] });
  assert.equal(known.sessions.length, 1);
  assert.equal(known.sessions[0].sessionId, local.sessionId);
  assert.equal(known.sessions[0].synthetic, false);
});

test('[REQ-038] resume labels, forks and repeated native identities are not unique destinations', async () => {
  const claude = { ...local, kind: 'claude' };
  const agent = { ...pane, agent: 'claude' };
  for (const args of [['--resume', 'project-name'], ['--session-id', 'original', '--fork-session']]) {
    const { sessions } = await inventory([claude], [agent], { pid: 101, argv: ['claude', ...args] });
    assert.ok(sessions.every(s => s.synthetic));
  }
  const one = { ...agent, nativeId: 'original' };
  const two = { ...one, paneId: 'w1:p2', terminalId: 'term-2' };
  const { sessions } = await discoverLive({
    listAgents: () => ({ agents: [one, two] }), listSessions: () => [claude],
    panePid: id => ({ pid: id === pane.paneId ? 101 : 202, name: 'claude' }),
  });
  assert.ok(sessions.every(s => s.synthetic));
});

test('[REQ-038] submission rechecks current identity, rejects unsafe states and never retries', async () => {
  const calls = [];
  const send = (fresh, options = {}) => sendLive(target, text, {
    discover: async () => ({ sessions: fresh ? [fresh] : [] }),
    prompt: async (...args) => { calls.push(args); return { ok: true }; }, ...options,
  });
  for (const change of [{ pid: 77 }, { synthetic: true }, { paneId: 'w1:p2' }, { terminalId: 'new' },
    { sessionId: 'different' }, { kind: 'claude' }, { status: 'unknown' }, { status: 'blocked' }]) {
    assert.equal((await send({ ...target, ...change })).ok, false);
  }
  assert.equal((await send({ ...target, status: 'working' })).busy, true);
  assert.equal((await send(null)).ok, false);
  assert.equal((await send(target, { submit: false })).ok, false);
  assert.equal(calls.length, 0);
  assert.deepEqual(await send({ ...target, status: 'done' }), { ok: true, mode: 'inject' });
  assert.deepEqual(calls, [[pane.paneId, text]]);
  const failed = await send(target, { prompt: async () => { calls.push('timeout'); throw Error('timeout'); } });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /timeout/);
  assert.equal(calls.length, 2);
});

test('[REQ-038] overlapping sends cannot both consume the same idle observation', async () => {
  const deps = { discover: async () => ({ sessions: [target] }), prompt: async () => ({ ok: true }) };
  const [first, second] = await Promise.all([sendLive(target, text, deps), sendLive(target, text, deps)]);
  assert.equal(first.ok, true);
  assert.equal(second.busy, true);
  assert.equal((await sendLive(target, text, deps)).ok, true);
});

test('[REQ-038] prompt is a single literal argv; server errors are failures even on exit 0', async () => {
  const run = async args => {
    assert.deepEqual(args, ['agent', 'prompt', pane.paneId, text]);
    return { json: { error: { message: 'blocked' } } };
  };
  const response = await promptAgentAsync(pane.paneId, text, run);
  assert.equal(response.ok, false);
  assert.match(response.error, /blocked/);
  const success = await promptAgentAsync(pane.paneId, text, async () => ({ json: { result: { type: 'agent_prompted' } } }));
  assert.equal(success.ok, true);
});

test('[REQ-038] dsh uses its verified injection socket and supports draft mode', async () => {
  const dsh = { ...target, kind: 'dsh', agent: 'dsh-tui' };
  const calls = [];
  const result = await sendLive(dsh, text, {
    submit: false, discover: async () => ({ sessions: [dsh] }),
    inject: async (...args) => { calls.push(args); return { ok: true }; },
    prompt: async () => assert.fail('not a native Herdr agent'),
  });
  assert.deepEqual(result, { ok: true, mode: 'inject' });
  assert.deepEqual(calls, [[local.sessionId, text, { submit: false }]]);
});

test('[REQ-038] local dsh works without Herdr but a disconnected Herdr session cannot become a direct send', async () => {
  const dsh = { ...local, kind: 'dsh' };
  const deps = { discover: async () => ({ sessions: [dsh], error: 'offline' }), inject: async () => ({ ok: true }) };
  assert.equal((await sendLive(dsh, text, deps)).ok, true);
  assert.equal((await sendLive({ ...dsh, paneId: pane.paneId }, text, deps)).ok, false);
  const conflict = { ...dsh, synthetic: true, paneId: pane.paneId, sessionId: 'herdr:orphan' };
  deps.discover = async () => ({ sessions: [dsh, conflict] });
  assert.equal((await sendLive(dsh, text, deps)).ok, false);
});

const createResult = { root_pane: { pane_id: pane.paneId, terminal_id: pane.terminalId }, tab: { tab_id: 'w1:t1' } };
const opts = { name: 'worker', cwd: '/repo dir', model: 'm', task: text };

test('[REQ-038] /new Herdr starts exactly the requested native CLI, pins ids and dispatches once', async () => {
  for (const agent of ['grok', 'claude', 'codex']) {
    const calls = [];
    let sent;
    const result = await launchHerdr({ ...opts, agent }, {
      run: args => {
        calls.push(args);
        if (args[0] === 'tab') return createResult;
        if (args[0] === 'pane') return { panes: [row(agent)] };
        return { agent: { agent, pane_id: pane.paneId, agent_status: 'idle', terminal_id: pane.terminalId } };
      },
      panePid: async () => ({ pid: 101, name: agent }), fileId: async () => null,
      prompt: async (...args) => { sent = Date.now(); calls.push(args); return { ok: true }; },
    });
    assert.equal(result.agent, agent);
    assert.equal(result.model, opts.model);
    assert.equal(result.cwd, opts.cwd);
    assert.ok(result.startedAt > 0 && result.startedAt <= sent);
    assert.equal(calls[0][calls[0].indexOf('--cwd') + 1], opts.cwd);
    const start = calls[1];
    assert.deepEqual(start.slice(0, 7), ['agent', 'start', 'worker', '--kind', agent, '--pane', pane.paneId]);
    const flags = start.slice(start.indexOf('--') + 1);
    assert.deepEqual(flags.slice(0, 2), [agent === 'claude' ? '--model' : '-m', 'm']);
    if (agent === 'codex') assert.equal(result.sessionId, null);
    else {
      assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(flags.slice(2), [agent === 'grok' ? '-s' : '--session-id', result.sessionId]);
    }
    assert.ok(calls.some(args => args[0] === pane.paneId && args[1] === text));
    assert.equal(calls.filter(a => a.includes(text)).length, 1);
  }
});

test('[REQ-038] /new Codex captures pane hook or new writable rollout on the original process only', async () => {
  for (const mode of ['hook', 'file', 'switch']) {
    let sent = 0;
    const result = await launchHerdr({ ...opts, agent: 'codex' }, {
      run: args => {
        if (args[0] === 'tab') return createResult;
        if (args[0] === 'pane') return { panes: [row('codex', mode === 'hook' ? 'actual' : null)] };
        return { agent: row('codex') };
      },
      panePid: async () => ({ pid: mode === 'switch' && sent ? 202 : 101, name: 'codex' }),
      fileId: async () => sent ? 'actual' : null,
      prompt: async () => { sent++; return { ok: true }; },
    });
    assert.equal(sent, 1);
    assert.equal(result.sessionId, mode === 'switch' ? null : 'actual');
  }
});

test('[REQ-038] /new refuses a conflicting hook even if agent start reported idle', async () => {
  const run = args => {
    if (args[0] === 'tab') return createResult;
    if (args[0] === 'pane') return { panes: [row('claude', 'wrong')] };
    return { agent: row('claude') };
  };
  await assert.rejects(launchHerdr({ ...opts, agent: 'claude' }, {
    run, panePid: async () => ({ pid: 101 }), prompt: async () => assert.fail('wrong target'),
  }), /身份/);
  await assert.rejects(launchHerdr({ ...opts, agent: 'codex' }, {
    run: args => args[0] === 'tab' ? createResult : { agent: row('codex'), panes: [row('codex', 'original')] },
    panePid: async () => ({ pid: 101, name: 'zsh' }), prompt: async () => assert.fail('wrong process'),
  }), /身份/);
});

test('[REQ-038] /new dsh boots only the CLI in the new shell and submits via its registered PID', async () => {
  const calls = [];
  const result = await launchHerdr({ ...opts, agent: 'dsh' }, {
    run: args => {
      calls.push(args);
      if (args[0] === 'tab') return createResult;
      return { agent: { agent: 'dsh-tui', pane_id: pane.paneId, terminal_id: pane.terminalId, agent_status: 'idle' } };
    },
    panePid: async () => ({ pid: 101 }),
    listDsh: () => [{ ...local, kind: 'dsh' }],
    inject: async (...args) => { calls.push(args); return { ok: true }; },
    prompt: async () => assert.fail('dsh uses its own socket'),
  });
  assert.equal(result.sessionId, local.sessionId);
  assert.equal(result.agent, 'dsh');
  assert.match(calls[1][3], /dsh-tui.*--model.*'m'/);
  assert.ok(!calls[1][3].includes(text));
  assert.deepEqual(calls.at(-1).slice(0, 2), [local.sessionId, text]);
});

test('[REQ-038] /new never sends to a replaced terminal or retries an unconfirmed dispatch', async () => {
  let count = 0;
  for (const terminal of ['replacement', pane.terminalId]) {
    const grok = row('grok', null, { terminal_id: terminal, agent_status: 'done' });
    const run = args => args[0] === 'tab' ? createResult : {
      agent: grok, panes: [grok],
    };
    const prompt = async () => { count++; return { ok: false, error: 'timeout' }; };
    await assert.rejects(launchHerdr(opts, { run, prompt, panePid: async () => ({ pid: 101 }) }),
      terminal === 'replacement' ? /身份/ : /timeout/);
  }
  assert.equal(count, 1);
});
