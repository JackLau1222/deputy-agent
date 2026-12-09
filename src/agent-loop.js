import { config } from './config.js';
import { createMessage, textOf, stripThinking } from './llm.js';
import { AGENTS } from './agents.js';
import { toolDefsFor, runTool, isParallelSafe } from './tools.js';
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
 * Consecutive parallel-safe tools run together; each other tool waits for
 * everything before it. Results retain the model's original call order.
 *
 * @param {object} opts
 * @param {string} opts.agentName  key in AGENTS
 * @param {string} opts.task       self-contained task text
 * @param {object} opts.ctx        { chatId, mcp, sendText, workspace, depth }
 * @param {Array}  opts.history    prior {role, content} turns (proxy only)
 * @param {Function} opts.callModel injected so tests can fake the model
 * @param {Function} opts.execTool  injected so tests can fake tool execution
 * @param {Function} opts.onProgress optional callback for live UI updates
 */
export async function runAgent({
  agentName,
  task,
  ctx,
  history = [],
  callModel = createMessage,
  execTool = runTool,
  onProgress = null,
}) {
  if (!Object.hasOwn(AGENTS, agentName)) throw new Error(`未知 agent: ${agentName}`);
  const def = AGENTS[agentName];

  const system = def.system.replaceAll('{{now}}', nowText());
  const tools = toolDefsFor(def.tools);
  const allowed = new Set(def.tools);
  const depth = ctx.depth ?? 0;

  const messages = normalizeHistory([...history, { role: 'user', content: task }]);

  const notifyProgress = (event) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({ agentName, depth, ...event });
    } catch {
      /* progress reporting must never break execution */
    }
  };

  const runCtx = {
    ...ctx,
    agentName,
    depth,
    allowedTools: def.tools,
    delegate: async (childName, childTask) => {
      const { bypassApproval, allowedTools, ...childCtx } = ctx;
      const child = await runAgent({
        agentName: childName,
        task: childTask,
        ctx: { ...childCtx, depth: depth + 1 },
        history: [],
        callModel,
        execTool,
        onProgress,
      });
      tokensIn += child.usage.tokensIn;
      tokensOut += child.usage.tokensOut;
      cacheRead += child.usage.cacheRead;
      cacheCreation += child.usage.cacheCreation;
      return child.text;
    },
  };

  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let cacheCreation = 0;

  const usageObj = () => ({ tokensIn, tokensOut, cacheRead, cacheCreation });

  const call = async (msgs, opts = {}) => {
    const resp = await callModel({
      ...(ctx?.model ? { model: ctx.model } : {}),
      system,
      messages: msgs,
      tools: opts.tools ?? tools,
      ...(opts.toolChoice === undefined ? {} : { toolChoice: opts.toolChoice }),
      maxTokens: def.maxTokens ?? config.llm.maxTokens,
    });
    tokensIn += resp.usage?.input_tokens ?? 0;
    tokensOut += resp.usage?.output_tokens ?? 0;
    cacheRead += resp.usage?.cache_read_input_tokens ?? 0;
    cacheCreation += resp.usage?.cache_creation_input_tokens ?? 0;
    return resp;
  };

  function toolResult(use, output, isError = Boolean(output?.error || output?.ok === false || output?.isError)) {
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? { ok: true });
    return {
      type: 'tool_result',
      tool_use_id: use.id,
      ...(isError ? { is_error: true } : {}),
      content: [{ type: 'text', text: clip(text, config.agent.maxToolResultChars) }],
    };
  }

  async function execute(use) {
    if (!allowed.has(use.name)) {
      return toolResult(use, { error: `未知或不允许的工具: ${use.name}` }, true);
    }
    const input = use.input ?? {};
    notifyProgress({ type: 'tool_start', step: steps, tool: use.name, input });
    try {
      log.debug(`[${agentName}] → ${use.name} ${clip(JSON.stringify(input), 200)}`);
      return toolResult(use, await execTool(use.name, input, runCtx));
    } catch (err) {
      const error = String(err?.message ?? err).slice(0, 800);
      log.warn(`[${agentName}] 工具 ${use.name} 失败: ${error}`);
      return toolResult(use, { error }, true);
    } finally {
      notifyProgress({ type: 'tool_end', step: steps, tool: use.name });
    }
  }

  while (steps < def.maxSteps) {
    steps += 1;
    notifyProgress({ type: 'step', step: steps, maxSteps: def.maxSteps });

    const resp = await call(messages);
    const rawContent = resp.content ?? [];
    messages.push({ role: 'assistant', content: rawContent });

    const toolUses = rawContent.filter((b) => b.type === 'tool_use');
    if (resp.stop_reason !== 'tool_use' || toolUses.length === 0) {
      const text = textOf(stripThinking(rawContent)) || '（没有产生文本回复）';
      notifyProgress({ type: 'done', steps });
      return { text, messages, steps, usage: usageObj(), agentName };
    }

    const results = [];
    for (let i = 0; i < toolUses.length;) {
      const use = toolUses[i];
      if (!isParallelSafe(use.name, use.input)) {
        results.push(await execute(use));
        i++;
        continue;
      }
      let end = i + 1;
      while (end < toolUses.length && isParallelSafe(toolUses[end].name, toolUses[end].input)) end++;
      results.push(...await Promise.all(toolUses.slice(i, end).map(execute)));
      i = end;
    }

    const remaining = def.maxSteps - steps;
    if (remaining > 0 && remaining <= BUDGET_WARN_STEPS) {
      results.push({ type: 'text', text: budgetNudge(remaining) });
    }

    messages.push({ role: 'user', content: results });
  }

  log.warn(`[${agentName}] 达到步数上限 ${def.maxSteps}，改用无工具收尾`);

  // Keep the tool definitions (and their cache prefix) during the final call.
  messages.at(-1).content.push({ type: 'text', text: EXHAUSTED_INSTRUCTION });
  let finalFailure = '收尾请求未返回文本';
  try {
    let resp;
    try {
      resp = await call(messages, { tools, toolChoice: { type: 'none' } });
    } catch (err) {
      if (!(err?.status >= 400 && err.status < 500 && err.status !== 429 && err.retryable !== true)) throw err;
      resp = await call(messages, { tools: [] });
    }
    const text = textOf(stripThinking(resp.content ?? []));
    if (text) {
      notifyProgress({ type: 'done', steps, truncated: true, recovered: true });
      return {
        text,
        messages,
        steps,
        truncated: true,
        recovered: true,
        usage: usageObj(),
        agentName,
      };
    }
  } catch (err) {
    finalFailure = '收尾请求失败';
    log.warn(`[${agentName}] 收尾调用失败:`, err?.message ?? err);
  }

  notifyProgress({ type: 'done', steps, truncated: true, recovered: false });
  return {
    text: `（这项任务执行了 ${steps} 步工具调用还没收敛，已中止。\n${finalFailure}——建议把任务拆小，或让它 spawn 一个 agent 到后台跑。）`,
    messages,
    steps,
    truncated: true,
    recovered: false,
    usage: usageObj(),
    agentName,
  };
}
