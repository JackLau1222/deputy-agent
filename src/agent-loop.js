import { config } from './config.js';
import { createMessage, textOf } from './llm.js';
import { AGENTS } from './agents.js';
import { toolDefsFor, runTool } from './tools.js';
import { log, clip } from './log.js';

function nowText() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const weekday = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} (${weekday})`;
}

/** Warn the model this many steps before the hard stop. */
export const BUDGET_WARN_STEPS = 2;

/**
 * The Messages API expects alternating user/assistant turns starting with a
 * user turn. Persisted history can violate that after trimming, so normalise.
 */
function normalizeHistory(history = []) {
  const out = [];
  for (const msg of history) {
    if (!msg?.role || !msg?.content) continue;
    const last = out[out.length - 1];
    if (last && last.role === msg.role) {
      last.content = `${last.content}\n\n${msg.content}`;
    } else {
      out.push({ role: msg.role, content: msg.content });
    }
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

/**
 * Nudge appended to the tool-result turn once the budget runs low.
 *
 * Without it the model keeps exploring at its own pace and is cut off
 * mid-thought; with it, it can still choose to conclude or hand the rest off.
 */
export function budgetNudge(remaining) {
  return `[预算提醒] 剩余 ${remaining} 步工具调用。现在必须做选择：信息已够就直接给最终答复；不够就把剩余工作 delegate 给子 agent（或 spawn_agent 派出去），本轮立刻收口。不要再开新的探查。`;
}

/** Instruction for the single tool-less call that closes an exhausted run. */
export const EXHAUSTED_INSTRUCTION = [
  '工具预算已经用尽，不能再调用任何工具。',
  '请基于上面已经完成的工作，直接给出最终答复：',
  '1) 已经确认的事实或产出（能给多少给多少）',
  '2) 还没做完的部分，明确说差在哪',
  '3) 建议下一步怎么办',
  '不要道歉，不要复述任务，直接从结论开始。',
].join('\n');

/**
 * Run one agent to completion (or until its step budget is exhausted).
 *
 * Two safety nets keep a budget overrun from becoming a dead end: the
 * low-budget nudge (the model can still choose to wrap up) and the final
 * tool-less call (whatever it did learn still reaches the user).
 *
 * @param {object} opts
 * @param {string} opts.agentName  key in AGENTS
 * @param {string} opts.task       self-contained task text
 * @param {object} opts.ctx        { chatId, mcp, sendText, workspace, depth }
 * @param {Array}  opts.history    prior {role, content} turns (proxy only)
 * @param {Function} opts.callModel injected so tests can fake the model
 */
export async function runAgent({ agentName, task, ctx, history = [], callModel = createMessage }) {
  const def = AGENTS[agentName];
  if (!def) throw new Error(`未知 agent: ${agentName}`);

  const system = def.system.replaceAll('{{now}}', nowText());
  const tools = toolDefsFor(def.tools);
  const depth = ctx.depth ?? 0;

  const messages = [...normalizeHistory(history), { role: 'user', content: task }];

  const runCtx = {
    ...ctx,
    agentName,
    depth,
    delegate: async (childName, childTask) => {
      const child = await runAgent({
        agentName: childName,
        task: childTask,
        ctx: { ...ctx, depth: depth + 1 },
        history: [],
        callModel,
      });
      return child.text;
    },
  };

  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;

  const call = async (msgs, opts = {}) => {
    const resp = await callModel({
      system,
      messages: msgs,
      tools: opts.tools ?? tools,
      maxTokens: def.maxTokens ?? config.llm.maxTokens,
    });
    tokensIn += resp.usage?.input_tokens ?? 0;
    tokensOut += resp.usage?.output_tokens ?? 0;
    return resp;
  };

  while (steps < def.maxSteps) {
    steps += 1;

    const resp = await call(messages);
    const content = resp.content ?? [];
    messages.push({ role: 'assistant', content });

    const toolUses = content.filter((b) => b.type === 'tool_use');
    if (resp.stop_reason !== 'tool_use' || toolUses.length === 0) {
      const text = textOf(content) || '（没有产生文本回复）';
      return { text, messages, steps, usage: { tokensIn, tokensOut }, agentName };
    }

    const results = [];
    for (const use of toolUses) {
      log.debug(`[${agentName}] → ${use.name} ${clip(JSON.stringify(use.input ?? {}), 200)}`);
      const output = await runTool(use.name, use.input ?? {}, runCtx);
      const text = typeof output === 'string' ? output : JSON.stringify(output);
      results.push({
        type: 'tool_result',
        tool_use_id: use.id,
        content: [{ type: 'text', text: clip(text, config.agent.maxToolResultChars) }],
      });
    }

    const remaining = def.maxSteps - steps;
    if (remaining > 0 && remaining <= BUDGET_WARN_STEPS) {
      results.push({ type: 'text', text: budgetNudge(remaining) });
    }

    messages.push({ role: 'user', content: results });
  }

  log.warn(`[${agentName}] 达到步数上限 ${def.maxSteps}，改用无工具收尾`);

  // The budget is gone but the work is not: one final call with an empty tool
  // list turns "8 steps of nothing" into a usable partial answer.
  messages.push({ role: 'user', content: EXHAUSTED_INSTRUCTION });
  try {
    const resp = await call(messages, { tools: [] });
    const text = textOf(resp.content ?? []);
    if (text) {
      return {
        text,
        messages,
        steps,
        truncated: true,
        recovered: true,
        usage: { tokensIn, tokensOut },
        agentName,
      };
    }
  } catch (err) {
    log.warn(`[${agentName}] 收尾调用失败:`, err?.message ?? err);
  }

  return {
    text: `（这项任务执行了 ${steps} 步工具调用还没收敛，已中止。\n已经查到的部分没能成文——建议把任务拆小，或让它 spawn 一个 agent 到后台跑。）`,
    messages,
    steps,
    truncated: true,
    recovered: false,
    usage: { tokensIn, tokensOut },
    agentName,
  };
}
