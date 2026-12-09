import test from 'node:test';
import assert from 'node:assert/strict';
import { assertConfig } from '../src/config.js';
import { buildGrokArgs, parseGrokOutput, runGrok } from '../src/grok-cli.js';

/* ------------------------------ REQ-030 ------------------------------ */

test('[REQ-030] AGENT_BACKEND=grok 时 assertConfig 不要求 CVIAUTO_API_KEY', () => {
  assert.doesNotThrow(() => {
    assertConfig({
      backend: 'grok',
      feishu: { appId: 'cli_test', appSecret: 'sec_test' },
      llm: { apiKey: undefined },
    });
  });

  assert.throws(
    () =>
      assertConfig({
        backend: 'llm',
        feishu: { appId: 'cli_test', appSecret: 'sec_test' },
        llm: { apiKey: undefined },
      }),
    /CVIAUTO_API_KEY/,
  );

  assert.throws(
    () =>
      assertConfig({
        backend: 'unknown',
        feishu: { appId: 'cli_test', appSecret: 'sec_test' },
        llm: { apiKey: 'k' },
      }),
    /AGENT_BACKEND/,
  );
});

test('[REQ-030] buildGrokArgs 构造 headless JSON 参数与可选会话续接', () => {
  const args = buildGrokArgs({
    prompt: 'hello',
    cwd: '/tmp/repo',
    sessionId: 'sess-123',
    model: 'gemini-4-neon',
    permissionMode: 'auto',
    maxTurns: 5,
  });
  assert.deepEqual(args, [
    '-p',
    'hello',
    '--output-format',
    'json',
    '--cwd',
    '/tmp/repo',
    '-r',
    'sess-123',
    '-m',
    'gemini-4-neon',
    '--permission-mode',
    'auto',
    '--max-turns',
    '5',
  ]);
});

test('[REQ-030] parseGrokOutput 提取正文、sessionId、轮数与 token/cache 用量', () => {
  const raw = JSON.stringify({
    text: 'done',
    sessionId: 'uuid-1',
    num_turns: 3,
    is_error: false,
    usage: {
      input_tokens: 1000,
      output_tokens: 50,
      cache_read_input_tokens: 800,
      cache_creation_input_tokens: 100,
    },
  });
  const parsed = parseGrokOutput(`some warning line\n${raw}`);
  assert.equal(parsed.text, 'done');
  assert.equal(parsed.sessionId, 'uuid-1');
  assert.equal(parsed.steps, 3);
  assert.deepEqual(parsed.usage, {
    tokensIn: 1000,
    tokensOut: 50,
    cacheRead: 800,
    cacheCreation: 100,
  });
});

test('[REQ-030] runGrok 透传成功结果并清晰报错超时与非零退出', async () => {
  const ok = await runGrok({
    prompt: 'ping',
    cwd: '/tmp',
    bin: '/usr/local/bin/grok',
    runImpl: async () => ({
      code: 0,
      timedOut: false,
      stdout: JSON.stringify({ text: 'pong', session_id: 's1', num_turns: 1, usage: { input_tokens: 10, output_tokens: 2 } }),
      stderr: '',
      error: null,
    }),
  });
  assert.equal(ok.text, 'pong');
  assert.equal(ok.sessionId, 's1');
  assert.equal(ok.usage.tokensIn, 10);

  await assert.rejects(
    () =>
      runGrok({
        prompt: 'slow',
        cwd: '/tmp',
        timeoutMs: 5000,
        runImpl: async () => ({ code: null, timedOut: true, stdout: '', stderr: '', error: null }),
      }),
    /超时/,
  );

  await assert.rejects(
    () =>
      runGrok({
        prompt: 'fail',
        cwd: '/tmp',
        runImpl: async () => ({ code: 1, timedOut: false, stdout: '', stderr: 'auth failed', error: null }),
      }),
    /auth failed/,
  );
});
