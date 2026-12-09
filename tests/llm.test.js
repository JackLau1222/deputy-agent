import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequestBody, createMessage, parseRetryAfterMs } from '../src/llm.js';
import { config } from '../src/config.js';

test('[REQ-032] request body uses chat model when present, otherwise the configured model', async () => {
  for (const model of ['chat-specific', '', undefined]) {
    await createMessage({ model, messages: [], maxAttempts: 1, fetchImpl: async (_, { body }) => {
      assert.equal(JSON.parse(body).model, model || config.llm.model);
      return Response.json({});
    } });
  }
});

/* ------------------------------ REQ-023 ------------------------------ */

test('[REQ-023] Prompt Caching 在 system 与最后一个 tool 注入 cache_control', () => {
  const tools = [
    { name: 'a', description: 'A', input_schema: { type: 'object', properties: {} } },
    { name: 'b', description: 'B', input_schema: { type: 'object', properties: {} } },
  ];

  const cached = buildRequestBody({
    model: 'test-model',
    maxTokens: 1024,
    system: 'sys prompt',
    messages: [{ role: 'user', content: 'hi' }],
    tools,
    promptCache: true,
  });

  assert.deepEqual(cached.system, [
    { type: 'text', text: 'sys prompt', cache_control: { type: 'ephemeral' } },
  ]);
  assert.equal(cached.tools[0].cache_control, undefined);
  assert.deepEqual(cached.tools[1].cache_control, { type: 'ephemeral' });

  const uncached = buildRequestBody({
    model: 'test-model',
    maxTokens: 1024,
    system: 'sys prompt',
    messages: [{ role: 'user', content: 'hi' }],
    tools,
    promptCache: false,
  });
  assert.equal(uncached.system, 'sys prompt');
  assert.equal(uncached.tools[1].cache_control, undefined);
  assert.equal(uncached.tool_choice, undefined);
});

test('[REQ-023] tool_choice 禁用工具调用时仍发送带缓存断点的工具定义', async () => {
  const toolChoice = { type: 'none' };
  const tools = [{ name: 'a', input_schema: { type: 'object', properties: {} } }];
  const messages = [{ role: 'user', content: 'hi' }];

  await createMessage({
    messages,
    tools,
    toolChoice,
    promptCache: true,
    fetchImpl: async (url, { body }) => {
      const request = JSON.parse(body);
      assert.deepEqual(request.tool_choice, toolChoice);
      assert.deepEqual(request.tools, [{ ...tools[0], cache_control: { type: 'ephemeral' } }]);
      return Response.json({ content: [{ type: 'text', text: 'ok' }] });
    },
    maxAttempts: 1,
  });
});

test('[REQ-023] 非 429 的 4xx 错误立即抛出，不重试', async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 400,
      headers: new Headers(),
      text: async () => 'invalid_request_error',
    };
  };

  await assert.rejects(
    () =>
      createMessage({
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: fakeFetch,
        sleepImpl: async () => {},
      }),
    /llm 400/,
  );
  assert.equal(calls, 1, '400 错误绝不能重试');
});

test('[REQ-023] 429 错误遵循 Retry-After 重试直到成功', async () => {
  let calls = 0;
  const sleeps = [];
  const fakeFetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '2' }),
        text: async () => 'rate limited',
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
    };
  };

  const res = await createMessage({
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: fakeFetch,
    sleepImpl: async (ms) => sleeps.push(ms),
  });

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(res.content[0].text, 'ok');
  assert.equal(parseRetryAfterMs('5'), 5000);
  assert.equal(parseRetryAfterMs('999', 60_000), 60_000);
});
