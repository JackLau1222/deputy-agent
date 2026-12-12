import test from 'node:test';
import assert from 'node:assert/strict';
import { assertConfig } from '../src/config.js';
import {
  ALL_BACKENDS, buildGrokArgs, buildClaudeArgs, buildCodexArgs, buildCustomArgs,
  parseClaudeOutput, parseCodexOutput, parseCustomOutput, runCliAgent,
  detectInstalledBackends, listGrokModels,
} from '../src/cli-agents.js';

const prompt = '-m $(touch oops) {session}';
const turn = { prompt, cwd: '/tmp/work space', model: 'm', sessionId: 's', maxTurns: 3, permissionMode: 'auto' };
const codexLog = `Reading additional input from stdin...
{"type":"thread.started","thread_id":"abc"}
{"type":"item.completed","item":{"type":"error","message":"Model metadata unavailable"}}
{"type":"item.completed","item":{"type":"agent_message","text":"first"}}
{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2,"cached_input_tokens":4}}
{"type":"item.completed","item":{"type":"agent_message","text":"second"}}
{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":3,"cached_input_tokens":6}}`;

test('[REQ-031] builders keep dash-prefixed prompts and custom substitutions as literal argv', () => {
  assert.deepEqual(buildGrokArgs(turn), [`--single=${prompt}`, '--output-format', 'json', '--cwd', turn.cwd,
    '-r', 's', '-m', 'm', '--permission-mode', 'auto', '--max-turns', '3']);
  assert.deepEqual(buildClaudeArgs(turn), ['-p', '--output-format', 'json', '-r', 's', '--model', 'm',
    '--permission-mode', 'auto', '--max-turns', '3', '--', prompt]);
  assert.deepEqual(buildCodexArgs({ ...turn, sessionId: null, sandbox: 'read-only' }), [
    'exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-C', turn.cwd, '-m', 'm', '--', prompt,
  ]);
  assert.deepEqual(buildCodexArgs({ ...turn, sandbox: 'read-only' }), [
    'exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-m', 'm', 's', '--', prompt,
  ]);
  assert.deepEqual(buildCustomArgs({ ...turn, argsTemplate: ['{cwd}', '{model}:{session}', '{prompt}'] }),
    [turn.cwd, 'm:s', prompt]);
  assert.throws(() => buildCustomArgs({ argsTemplate: [5] }), /AGENT_CUSTOM_ARGS_JSON/);
});

test('[REQ-037] legacy fork options cannot change Grok or Claude resume arguments', () => {
  for (const build of [buildGrokArgs, buildClaudeArgs]) {
    assert.deepEqual(build({ ...turn, forkSession: true }), build(turn));
  }
});

test('[REQ-037] Grok lock errors explain non-delivery without suggesting a fork', async () => {
  await assert.rejects(runCliAgent({
    backend: 'grok', ...turn,
    cfg: { cliAgents: { grok: { bin: '/fake/grok' } } },
    runImpl: async () => ({
      code: 1, stderr: "session 's' is open in another grok process (pid 123). Add --fork-session to branch off a copy instead.",
    }),
  }), (err) => {
    assert.match(err.message, /占用.*未发送/);
    assert.doesNotMatch(err.message, /fork/);
    return true;
  });
});

test('[REQ-031] Claude JSON, Codex JSONL and plain/JSON custom output normalize consistently', () => {
  const parsed = parseClaudeOutput('log\n{"result":"hello","session_id":"abc","num_turns":2,"subtype":"success","usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":3,"cache_creation_input_tokens":4}}');
  assert.deepEqual(parsed, { text: 'hello', sessionId: 'abc', steps: 2, stopReason: 'success', isError: false,
    usage: { tokensIn: 1, tokensOut: 2, cacheRead: 3, cacheCreation: 4 } });
  assert.deepEqual(parseCodexOutput(codexLog), { text: 'first\nsecond', sessionId: 'abc', steps: 2,
    usage: { tokensIn: 22, tokensOut: 5, cacheRead: 10, cacheCreation: 0 }, isError: false, stopReason: '' });
  assert.equal(parseCodexOutput(`${codexLog}\n{"type":"turn.failed","error":{"message":"failed"}}`).isError, true);
  assert.equal(parseCodexOutput('{"type":"error","message":"denied"}').isError, true);
  assert.equal(parseCustomOutput(' hi \n').text, 'hi');
  assert.equal(parseCustomOutput('{"result":"ok","sessionId":"abc"}').sessionId, 'abc');
});

test('[REQ-031] CLI runner uses injected process with cwd/timeout and surfaces failures', async () => {
  const cfg = { cliAgents: { codex: { bin: '/bin/test', timeoutMs: 456, sandbox: 'read-only' } } };
  const go = (runImpl) => runCliAgent({ backend: 'codex', ...turn, cfg, runImpl });
  const ok = await go(async (bin, args, opts) => {
    assert.equal(bin, '/bin/test');
    assert.deepEqual(args, buildCodexArgs({ ...turn, sandbox: 'read-only' }));
    assert.deepEqual(opts, { cwd: turn.cwd, timeoutMs: 456 });
    return { code: 0, stdout: codexLog };
  });
  assert.equal(ok.recovered, false);
  assert.equal(ok.sessionId, 'abc');
  for (const [result, re] of [[{ error: Error('ENOENT') }, /无法启动.*ENOENT/],
    [{ timedOut: true }, /超时/], [{ code: 3, stderr: 'oops' }, /oops/],
    [{ code: 0, stdout: '{"type":"turn.failed","error":{"message":"bad model"}}' }, /bad model/]]) {
    await assert.rejects(go(async () => result), re);
  }
});

test('[REQ-031] configuration, executable detection, best-effort model listing', async () => {
  const cfg = { feishu: { appId: 'id', appSecret: 'secret' }, llm: {}, cliAgents: { custom: { bin: '/test' } } };
  for (const backend of ALL_BACKENDS) {
    if (backend === 'llm') assert.throws(() => assertConfig({ ...cfg, backend }), /CVIAUTO/);
    else assert.doesNotThrow(() => assertConfig({ ...cfg, backend }));
    assert.throws(() => assertConfig({ ...cfg, backend, feishu: {} }), /LARK_APP_ID.*LARK_APP_SECRET/);
  }
  assert.throws(() => assertConfig({ ...cfg, backend: 'custom', cliAgents: {} }), /AGENT_CUSTOM_BIN/);
  assert.deepEqual(detectInstalledBackends(cfg, (p) => assert.equal(p, '/test')), {
    llm: false, custom: true, claude: false, grok: false, codex: false,
  });
  let calls = 0;
  const opts = { bin: '/fake/grok', runImpl: async (bin, args, { timeoutMs }) => {
    calls++;
    assert.deepEqual(args, ['models']);
    assert.equal(timeoutMs, 5000);
    return { code: 0, stdout: 'Models:\n- alpha\n* beta (default)\n' };
  } };
  for (let i = 0; i < 2; i++) assert.deepEqual(await listGrokModels(opts), ['alpha', 'beta']);
  assert.equal(calls, 1);
});
