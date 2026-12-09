import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, budgetNudge, EXHAUSTED_INSTRUCTION } from '../src/agent-loop.js';
import { AGENTS } from '../src/agents.js';

test('[REQ-032] agent forwards only explicit model overrides', async () => {
  for (const ctx of [{}, { model: 'chat-specific' }]) {
    let calls = 0;
    await runAgent({ agentName: 'proxy', task: 'hello', ctx, callModel: async (args) => {
      calls++;
      assert.equal(Object.hasOwn(args, 'model'), Object.hasOwn(ctx, 'model'));
      assert.equal(args.model, ctx.model);
      return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };
    } });
    assert.equal(calls, 1);
  }
});

/**
 * These tests drive the loop with a fake model, so the two behaviours that
 * matter — telling the model its budget is nearly gone, and turning an
 * exhausted run into a real answer — are pinned down without network calls.
 */

/** A model that always asks for one more tool call, until told otherwise. */
function toolLoopModel(seen) {
  return async ({ messages, tools, toolChoice }) => {
    seen.push({ messages: structuredClone(messages), tools, toolChoice });
    // After the tool-less closing call, answer like a model would.
    if (toolChoice?.type === 'none' || !tools || tools.length === 0) {
      return {
        content: [{ type: 'text', text: '已查到的结论：A；还差：B' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    }
    return {
      content: [{ type: 'tool_use', id: `t${seen.length}`, name: 'now', input: {} }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  };
}

function textBlocks(messages) {
  const out = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block?.type === 'text' && block.text) out.push(block.text);
    }
  }
  return out.join('\n');
}

/* ------------------------------ REQ-019 ------------------------------ */

test('[REQ-019] 预算见底时把提醒塞进工具结果，而不是新开一轮', () => {
  const seen = [];
  return runAgent({
    agentName: 'reporter', // maxSteps = 4，方便把预算耗尽
    task: '写个报告',
    ctx: { depth: 0 },
    callModel: toolLoopModel(seen),
  }).then(() => {
    // 第 2 步后剩余 2，第 3 步后剩余 1 —— 两次都该带提醒
    const withNudge = seen.filter((s) => textBlocks(s.messages).includes('[预算提醒]'));
    assert.ok(withNudge.length >= 2, `应至少注入两次预算提醒，实际 ${withNudge.length}`);
    assert.match(textBlocks(seen.at(-1).messages), /剩余 2 步/);
    assert.match(textBlocks(seen.at(-1).messages), /剩余 1 步/);

    // 提醒必须跟 tool_result 在同一条 user 消息里，否则破坏 user/assistant 交替
    for (const s of seen) {
      for (const msg of s.messages) {
        if (!Array.isArray(msg.content)) continue;
        const kinds = new Set(msg.content.map((b) => b.type));
        if (kinds.has('text') && kinds.size > 1) {
          assert.equal(msg.role, 'user');
          assert.ok(kinds.has('tool_result'), '文本块只能是 tool_result 的补充');
        }
      }
    }
  });
});

test('[REQ-019] 步数耗尽后追加一次无工具调用，把结论捞回来', async () => {
  const seen = [];
  const result = await runAgent({
    agentName: 'reporter',
    task: '写个报告',
    ctx: { depth: 0 },
    callModel: toolLoopModel(seen),
  });

  const last = seen.at(-1);
  assert.deepEqual(last.toolChoice, { type: 'none' });
  assert.deepEqual(last.tools, seen[0].tools, '工具定义应保留缓存前缀');
  assert.deepEqual(last.messages.at(-1).content.at(-1), { type: 'text', text: EXHAUSTED_INSTRUCTION });
  assert.equal(last.messages.at(-1).content[0].type, 'tool_result');
  assert.ok(last.messages.every((msg, i) => msg.role === (i % 2 ? 'assistant' : 'user')));
  assert.equal(result.truncated, true);
  assert.equal(result.recovered, true, '收尾成功要标记 recovered');
  assert.match(result.text, /已查到的结论/);
  assert.doesNotMatch(result.text, /还没收敛/, '不应再交白卷');
  assert.equal(result.steps, AGENTS.reporter.maxSteps, '不能偷偷多跑一步工具');
});

test('[REQ-019] 收尾调用失败才退回占位文本，并说明原因', async () => {
  let calls = 0;
  const result = await runAgent({
    agentName: 'reporter',
    task: '写个报告',
    ctx: { depth: 0 },
    callModel: async ({ tools, toolChoice }) => {
      calls += 1;
      if (toolChoice?.type === 'none' || !tools?.length) throw Object.assign(new Error('gateway 502'), { status: 502 });
      return {
        content: [{ type: 'tool_use', id: `t${calls}`, name: 'now', input: {} }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });

  assert.equal(result.truncated, true);
  assert.equal(result.recovered, false);
  assert.equal(calls, AGENTS.reporter.maxSteps + 1);
  assert.match(result.text, /还没收敛/);
  assert.match(result.text, /spawn/);
});

test('[REQ-023] 网关拒绝 tool_choice: none 时仅回退一次到空工具列表', async () => {
  const seen = [];
  const model = toolLoopModel(seen);
  const calls = [];
  const result = await runAgent({
    agentName: 'reporter', task: '收尾', ctx: {},
    callModel: async (req) => {
      calls.push({ tools: req.tools, toolChoice: req.toolChoice });
      if (req.toolChoice?.type === 'none') throw Object.assign(new Error('unsupported'), { status: 400, retryable: false });
      return model(req);
    },
  });
  assert.equal(result.recovered, true);
  assert.equal(calls.length, AGENTS.reporter.maxSteps + 2);
  assert.deepEqual(calls.at(-1), { tools: [], toolChoice: undefined });
});

test('[REQ-019] 正常结束不触发收尾调用', async () => {
  let calls = 0;
  const result = await runAgent({
    agentName: 'reporter',
    task: '一句话回答',
    ctx: { depth: 0 },
    callModel: async () => {
      calls += 1;
      return {
        content: [{ type: 'text', text: '直接回答' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.text, '直接回答');
  assert.equal(result.truncated, undefined);
});

test('[REQ-019] 预算提醒文案包含收口与派活两条出路', () => {
  const text = budgetNudge(2);
  assert.match(text, /剩余 2 步/);
  assert.match(text, /最终答复/);
  assert.match(text, /delegate|spawn_agent/);
  assert.match(EXHAUSTED_INSTRUCTION, /不能再调用任何工具/);
  assert.match(EXHAUSTED_INSTRUCTION, /还没做完/);
});

/* ------------------------------ REQ-023 ------------------------------ */

test('[REQ-023] 同轮只读工具并行且保持结果顺序，保留原始 thinking 块', async () => {
  const seenMsgs = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let turn = 0;
  const raw = [
    { type: 'thinking', thinking: 'internal', signature: 'signed' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'tool_use', id: 'u1', name: 'now', input: { tag: 'first' } },
    { type: 'tool_use', id: 'u2', name: 'now', input: { tag: 'second' } },
  ];

  const result = await runAgent({
    agentName: 'reporter',
    task: '并行查',
    ctx: { depth: 0 },
    callModel: async ({ messages }) => {
      seenMsgs.push(structuredClone(messages));
      turn += 1;
      if (turn === 1) {
        return {
          content: raw,
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 8 },
        };
      }
      return {
        content: [{ type: 'text', text: '汇总完毕' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 10 },
      };
    },
    execTool: async (_name, input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, input.tag === 'first' ? 25 : 5));
      inFlight -= 1;
      return { echoed: input.tag };
    },
  });

  assert.equal(maxInFlight, 2, '同一轮的两个工具调用必须并发执行');
  assert.equal(result.text, '汇总完毕');
  assert.equal(result.usage.cacheRead, 18);

  const secondCallMsgs = seenMsgs[1];
  const assistantTurn = secondCallMsgs.find((m) => m.role === 'assistant');
  assert.deepEqual(assistantTurn.content, raw);
  const toolResults = secondCallMsgs.at(-1).content;
  assert.deepEqual(
    toolResults.map((r) => r.tool_use_id),
    ['u1', 'u2'],
    '并发结果必须保持原始 tool_use 顺序',
  );
});

test('[REQ-023] 白名单阻止模型调用未授权工具，写工具串行且异常不影响后续执行', async () => {
  const uses = [
    ['read_file', 'a'], ['list_dir', 'b'], ['write_file', 'c'],
    ['write_file', 'd'], ['jira_add_comment', 'e'], ['now', 'f'],
  ].map(([name, id]) => ({ type: 'tool_use', name, id, input: { id } }));
  const trace = [];
  let recordedCtx;
  let results;
  await runAgent({
    agentName: 'code', task: 'mixed', ctx: {},
    callModel: async ({ messages }) => {
      if (messages.length === 1) return { content: uses, stop_reason: 'tool_use' };
      results = messages.at(-1).content;
      return { content: [{ type: 'text', text: 'done' }] };
    },
    execTool: async (_name, { id }, ctx) => {
      recordedCtx = ctx;
      trace.push(`start:${id}`);
      await Promise.resolve();
      trace.push(`end:${id}`);
      if (id === 'c') throw new Error('failed write');
      return { id };
    },
  });
  assert.deepEqual(recordedCtx.allowedTools, AGENTS.code.tools);
  assert.deepEqual(trace, [
    'start:a', 'start:b', 'end:a', 'end:b', 'start:c', 'end:c', 'start:d', 'end:d', 'start:f', 'end:f',
  ]);
  assert.deepEqual(results.map((result) => result.tool_use_id), uses.map((use) => use.id));
  assert.equal(results[2].is_error, true);
  assert.equal(JSON.parse(results[2].content[0].text).error, 'failed write');
  assert.equal(results[4].is_error, true);
  assert.equal(JSON.parse(results[4].content[0].text).error, '未知或不允许的工具: jira_add_comment');
});

test('[REQ-023] 委派不继承审批绕过或父白名单，子 agent 用量合并进父级', async () => {
  let childCtx;
  const result = await runAgent({
    agentName: 'proxy', task: 'parent', ctx: { bypassApproval: ['write_file'], allowedTools: ['delegate'] },
    callModel: async ({ messages }) => {
      const child = messages[0].content === 'child';
      const usage = child
        ? { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5 }
        : { input_tokens: 7, output_tokens: 11, cache_read_input_tokens: 13, cache_creation_input_tokens: 17 };
      if (messages.length > 1) return { content: [{ type: 'text', text: 'done' }], usage };
      const input = child ? {} : { agent: 'code', task: 'child' };
      return { content: [{ type: 'tool_use', id: 't', name: child ? 'now' : 'delegate', input }], stop_reason: 'tool_use', usage };
    },
    execTool: async (name, input, ctx) => {
      if (name === 'delegate') return ctx.delegate(input.agent, input.task);
      childCtx = ctx;
      return { ok: true };
    },
  });
  assert.deepEqual(childCtx.allowedTools, AGENTS.code.tools);
  assert.equal(childCtx.bypassApproval, undefined);
  assert.deepEqual(result.usage, { tokensIn: 18, tokensOut: 28, cacheRead: 34, cacheCreation: 44 });
});
