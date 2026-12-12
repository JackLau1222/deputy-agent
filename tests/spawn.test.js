import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sanitizeName, flattenTask, resolveSpawnMode, buildInteractiveAgentCmd, buildTerminalLauncherScript,
  launchTerminal, shellQuote } from '../scripts/spawn-agent.mjs';
import { parseSpawnArgs } from '../src/spawn-command.js';
import { runTool } from '../src/tools.js';
import { config } from '../src/config.js';

test('[REQ-033] spawn tool forwards launcher flags before literal task and registers only after successful open', async () => {
  const task = '--cmd', rows = [], links = [];
  const opts = { agent: 'claude', mode: 'terminal', model: 'some model', task, cwd: '/tmp/fake' };
  const launched = { ok: true, mode: 'terminal', paneId: 'terminal:1-name', agent: 'claude', name: 'name', cwd: opts.cwd, sessionId: 'linked' };
  let success = false;
  const ctx = { bypassApproval: ['spawn_agent'], chatId: 'chat', tasks: {
    create: (r) => { rows.push(r); return { id: 7 }; }, linkSession: (...args) => links.push(args),
  },
    execSpawnScript: async (bin, [script, ...args]) => {
      assert.equal(bin, process.execPath); assert.ok(script.endsWith('/scripts/spawn-agent.mjs'));
      for (const [flag, expected] of [['--agent', 'claude'], ['--bin', config.cliAgents.claude.bin], ['--model', 'some model'],
        ['--mode', 'terminal'], ['--terminal-app', config.spawn.terminalApp], ['--cwd', opts.cwd]]) {
        assert.equal(args[args.indexOf(flag) + 1], expected);
      }
      assert.deepEqual(args.slice(-2), ['--', '--cmd']);
      return success ? { status: 0, stdout: JSON.stringify(launched) } : { status: 1, stderr: 'open failed', stdout: '' };
    } };
  assert.equal((await runTool('spawn_agent', opts, ctx)).ok, false);
  assert.equal(rows.length, 0);
  success = true;
  const res = await runTool('spawn_agent', opts, ctx);
  assert.equal(res.taskId, 7); assert.equal(res.mode, 'terminal');
  assert.equal(rows[0].paneId, launched.paneId); assert.equal(rows[0].task, task);
  assert.deepEqual(links, [[7, { sessionId: launched.sessionId }]]);
  ctx.tasks.linkSession = () => { throw Error('busy'); };
  assert.equal((await runTool('spawn_agent', opts, ctx)).watching, true);
});

test('[REQ-049] proxy and scheduled spawns resolve the model before approval or opening any window', async t => {
  const saved = config.models.choices;
  config.models.choices = [];
  t.after(() => { config.models.choices = saved; });
  const argv = [], requests = [];
  const ctx = {
    chatId: 'chat', listModels: async () => ['gemini-4-neon', 'gemini-4-carbon'],
    approvalGate: true, approvalExemptTools: [],
    approvals: { request(req) { requests.push(req); return { id: 'abc123', summary: 'start' }; } },
    execSpawnScript: async (_, args) => {
      argv.push(args);
      return { status: 1, stderr: 'stopped before launch', stdout: '' };
    },
  };
  const input = { agent: 'grok', model: 'neon', task: 'inspect' };
  await runTool('spawn_agent', input, ctx);
  assert.equal(requests[0].input.model, 'gemini-4-neon');
  assert.equal(argv.length, 0);
  ctx.bypassApproval = ['spawn_agent'];
  await runTool('spawn_agent', input, ctx);
  assert.equal(argv[0][argv[0].indexOf('--model') + 1], 'gemini-4-neon');
  assert.match((await runTool('spawn_agent', { ...input, model: 'gemini' }, ctx)).error, /多个/);
  ctx.listModels = async () => ['gemini-4-neon-preview'];
  const stale = await runTool('spawn_agent', requests[0].input, { ...ctx, approved: true });
  assert.match(stale.error, /审批/);
  ctx.listModels = async () => [];
  assert.match((await runTool('spawn_agent', input, ctx)).error, /模型列表/);
  assert.equal(argv.length, 1);
});

test('[REQ-033] /new long flags preserve -m in task; auto/herdr/terminal resolution', () => {
  assert.deepEqual(parseSpawnArgs('--agent claude --model opus git commit -m fix'), {
    task: 'git commit -m fix', cwd: '', split: false, name: '', agent: 'claude', model: 'opus',
  });
  assert.equal(resolveSpawnMode({ platform: 'darwin', hasHerdr: true }), 'herdr');
  assert.equal(resolveSpawnMode({ platform: 'darwin', hasHerdr: false }), 'terminal');
  assert.equal(resolveSpawnMode({ mode: 'herdr', platform: 'linux' }), 'herdr');
  assert.throws(() => resolveSpawnMode({ platform: 'linux', hasHerdr: false }), /herdr/);
  assert.throws(() => resolveSpawnMode({ mode: 'terminal', platform: 'linux' }), /macOS/);
});

test('[REQ-033] shell quoting and launcher preserve literal prompt, cwd, exit status and traps', (t) => {
  assert.equal(shellQuote("'; rm -rf ~; '"), "''\\''; rm -rf ~; '\\'''");
  const task = "-dash ' $(printf UNQUOTED) `printf UNQUOTED`\nsecond line";
  const sessionId = 'c3612ccb-87c9-4ad9-bebe-8a8b19acd690';
  for (const agent of ['grok', 'claude', 'codex']) {
    const cmd = buildInteractiveAgentCmd({ agent, task, bin: 'printf', model: "m'1", sessionId });
    assert.match(cmd, / -- '/);
    if (agent === 'codex') assert.ok(!cmd.includes(sessionId));
    else assert.ok(cmd.includes(` ${agent === 'claude' ? '--session-id' : '-s'} ${shellQuote(sessionId)} -- `));
    assert.ok(cmd.endsWith(shellQuote(task)));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deputy 'spawn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'test.pid'), doneFile = path.join(dir, 'test.done.json');
  const command = buildInteractiveAgentCmd({ cmd: "printf '%s'", task });
  const script = buildTerminalLauncherScript({ cwd: dir, agentCmd: `${command}; (exit 23)`, pidFile, doneFile });
  assert.match(script, /^#!\/bin\/zsh/);
  assert.match(script, /DONE_WRITTEN=1/);
  assert.match(script, /trap 'finish' EXIT/);
  for (const [sig, rc] of [['HUP', 129], ['INT', 130], ['TERM', 143]]) {
    assert.ok(script.includes(`trap 'RC=${rc}; exit ${rc}' ${sig}`));
  }
  const res = spawnSync('/bin/sh', [], { input: script, encoding: 'utf8' });
  assert.equal(res.status, 23);
  assert.equal(res.stdout, task);
  assert.equal(fs.existsSync(pidFile), false);
  assert.equal(JSON.parse(fs.readFileSync(doneFile)).exitCode, 23);
});

test('[REQ-033] terminal launch uses open argv; failed open does not leave a launcher or report success', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { dir, cwd: dir, agent: 'grok', task: '-example', name: 'good', model: 'm', terminalApp: 'Terminal' };
  let meta;
  const result = launchTerminal({ ...opts, openImpl: (bin, argv) => {
    assert.equal(bin, 'open'); assert.deepEqual(argv.slice(0, 2), ['-a', 'Terminal']);
    assert.ok(fs.statSync(argv[2]).mode & 0o100);
    const metaPath = argv[2].replace(/\.command$/, '.meta.json');
    meta = JSON.parse(fs.readFileSync(metaPath));
    assert.equal(fs.statSync(metaPath).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(argv[2], 'utf8').includes(` -s '${meta.sessionId}' -- `));
    return { status: 0 };
  } });
  assert.match(result.paneId, /^terminal:[a-zA-Z0-9_-]+$/);
  assert.equal(result.mode, 'terminal');
  assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(meta, { agent: 'grok', sessionId: result.sessionId, cwd: dir, createdAt: meta.createdAt });
  assert.ok(Number.isFinite(meta.createdAt));
  assert.throws(() => launchTerminal({ ...opts, name: 'bad', openImpl: () => ({ status: 1, stderr: 'not found' }) }), /not found/);
  const prefix = path.basename(result.scriptPath, '.command');
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${prefix}.command`, `${prefix}.meta.json`]);
  for (const overrides of [{ agent: 'codex' }, { cmd: 'custom-command' }]) {
    const r = launchTerminal({ ...opts, ...overrides, name: overrides.agent || 'custom', openImpl: () => ({ status: 0 }) });
    assert.equal(r.sessionId, null);
  }
});

/* ------------------------------ REQ-014 ------------------------------ */

test('[REQ-014] agent 名字按 herdr 规则生成与归一', () => {
  assert.equal(sanitizeName('', 'spawn-120000'), 'spawn-120000', '空值用默认名');
  assert.equal(sanitizeName('Build Check!', 'x'), 'build-check', '非法字符折成短横');
  assert.equal(sanitizeName('  --Foo__Bar--  ', 'x'), 'foo__bar', '首尾短横被裁掉');
});

test('[REQ-014] 非法 agent 名字要报错而不是硬塞给 herdr', () => {
  assert.throws(() => sanitizeName('123abc', 'x'), /不合法/, '不能以数字开头');
  assert.throws(() => sanitizeName('a'.repeat(40), 'x'), /不合法/, '超过 32 字符');
});

test('[REQ-014] 任务文本压成单行（pane run 每个换行都会回车）', () => {
  const task = '第一行\n第二行\n\n  第三行  ';
  assert.equal(flattenTask(task), '第一行 第二行 第三行');
});

test('[REQ-014] 空白任务归一为空串，交给调用方判断', () => {
  assert.equal(flattenTask('   \n\t\n '), '');
  assert.equal(flattenTask(undefined), '');
});

/* ------------------------------ REQ-015 ------------------------------ */

test('[REQ-015] /new 解析任务与可选参数', () => {
  assert.deepEqual(parseSpawnArgs('把 docs 补上'), {
    task: '把 docs 补上',
    cwd: '',
    name: '',
    split: false,
  });

  assert.deepEqual(parseSpawnArgs('--cwd ~/VQC0901 --name build-check --split 跑一遍构建'), {
    task: '跑一遍构建',
    cwd: '~/VQC0901',
    name: 'build-check',
    split: true,
  });
});

test('[REQ-015] 短选项同样可用', () => {
  const parsed = parseSpawnArgs('-c /tmp -n quick -s 跑一下');
  assert.equal(parsed.cwd, '/tmp');
  assert.equal(parsed.name, 'quick');
  assert.equal(parsed.split, true);
  assert.equal(parsed.task, '跑一下');
});

test('[REQ-015] 缺任务 / 缺参数 / 未知参数都要报错', () => {
  assert.match(parseSpawnArgs('').error, /缺任务描述/);
  assert.match(parseSpawnArgs('   ').error, /缺任务描述/);
  assert.match(parseSpawnArgs('--cwd').error, /缺参数/);
  assert.match(parseSpawnArgs('--nope 任务').error, /未知参数/);
});

test('[REQ-015] 任务里的中文与多词完整保留', () => {
  const parsed = parseSpawnArgs('把  VQC0901   的  design 文档  补齐');
  assert.equal(parsed.task, '把 VQC0901 的 design 文档 补齐');
});
