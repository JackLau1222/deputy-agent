import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgent, budgetNudge, EXHAUSTED_INSTRUCTION } from '../src/agent-loop.js';
import { AGENTS } from '../src/agents.js';

/**
 * These tests drive the loop with a fake model, so the two behaviours that
 * matter — telling the model its budget is nearly gone, and turning an
 * exhausted run into a real answer — are pinned down without network calls.
 */

/** A model that always asks for one more tool call, until told otherwise. */
function toolLoopModel(seen) {
  return async ({ messages, tools }) => {
    seen.push({ messages, tools });
    // After the tool-less closing call, answer like a model would.
    if (!tools || tools.length === 0) {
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
  assert.deepEqual(last.tools, [], '收尾调用必须禁用工具');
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
    callModel: async ({ tools }) => {
      calls += 1;
      if (!tools || tools.length === 0) throw new Error('gateway 502');
      return {
        content: [{ type: 'tool_use', id: `t${calls}`, name: 'now', input: {} }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });

  assert.equal(result.truncated, true);
  assert.equal(result.recovered, false);
  assert.match(result.text, /还没收敛/);
  assert.match(result.text, /spawn/);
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
