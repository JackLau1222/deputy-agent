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
 * Run one agent to completion (or until its step budget is exhausted).
 *
 * @param {object} opts
 * @param {string} opts.agentName  key in AGENTS
 * @param {string} opts.task       self-contained task text
 * @param {object} opts.ctx        { chatId, mcp, sendText, workspace, depth }
 * @param {Array}  opts.history    prior {role, content} turns (proxy only)
 */
export async function runAgent({ agentName, task, ctx, history = [] }) {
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
      });
      return child.text;
    },
  };

  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;

  while (steps < def.maxSteps) {
    steps += 1;

    const resp = await createMessage({
      system,
      messages,
      tools,
      maxTokens: def.maxTokens ?? config.llm.maxTokens,
    });

    const content = resp.content ?? [];
    tokensIn += resp.usage?.input_tokens ?? 0;
    tokensOut += resp.usage?.output_tokens ?? 0;
    messages.push({ role: 'assistant', content });

    const toolUses = content.filter((b) => b.type === 'tool_use');
    if (resp.stop_reason !== 'tool_use' || toolUses.length === 0) {
      const text = textOf(content) || '（没有产生文本回复）';
      return { text, messages, steps, usage: { tokensIn, tokensOut }, agentName };
    }

    const results = [];
    for (const call of toolUses) {
      log.debug(`[${agentName}] → ${call.name} ${clip(JSON.stringify(call.input ?? {}), 200)}`);
      const output = await runTool(call.name, call.input ?? {}, runCtx);
      const text = typeof output === 'string' ? output : JSON.stringify(output);
      results.push({
        type: 'tool_result',
        tool_use_id: call.id,
        content: [{ type: 'text', text: clip(text, config.agent.maxToolResultChars) }],
      });
    }
    messages.push({ role: 'user', content: results });
  }

  log.warn(`[${agentName}] 达到步数上限 ${def.maxSteps}，中止`);
  return {
    text: `（这项任务执行了 ${steps} 步还没收敛，已中止。建议拆成更小的任务再试。）`,
    messages,
    steps,
    truncated: true,
    usage: { tokensIn, tokensOut },
    agentName,
  };
}
