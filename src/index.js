import { config, assertConfig } from './config.js';
import { log } from './log.js';
import { connectAll } from './mcp.js';
import {
  startEventStream,
  sendText,
  sendRichReply,
  createProgressCardController,
  isWsHealthy,
  reactWorking,
  reactSettle,
} from './feishu.js';
import { store } from './store.js';
import { enqueue } from './queue.js';
import { runAgent } from './agent-loop.js';
import { chatSettings, defaultModelFor, runCliAgent } from './cli-agents.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { buildDailyJiraReport } from './daily-report.js';
import { createDailyReportJob } from './daily-job.js';
import { startPoller, rememberChatMode } from './poller.js';
import { createControl, canControl } from './control.js';
import { runTool, tasks, onceTasks } from './tools.js';
import { approvals } from './approvals.js';
import { discoverLive, sendLive } from './live.js';
import { startSelfEdit, confirmSelfEdit, headCommit } from './selfedit/run.js';
import { createCommandRouter } from './commands.js';
import path from 'node:path';
import { createMessage } from './llm.js';
import { createModuleHost } from './modules/host.js';
import { createModuleRunner } from './modules/runner.js';
import { createModuleRpcServer, createDefaultCompleteAi } from './modules/rpc.js';
import { createModuleOutputPolicy } from './modules/output.js';
import { resolveReplyBinding, bindModuleReply } from './reply-routing.js';

let mcp = {};
let wsClient;
const STARTED_AT = Date.now();

const ownerChat = store.getJson('control:ownerChatId');
const control = createControl({
  store, tasks, discover: discoverLive, submit: sendLive, deliver: sendRichReply,
  authorized: msg => canControl(msg, config.security, ownerChat),
  spawn: (input, msg) => {
    const { backend, model } = chatSettings(store, msg.chatId);
    return runTool('spawn_agent', { ...input, mode: 'herdr', model: input.model || (input.agent === backend ? model : '') },
      { ...msg, control, bypassApproval: ['spawn_agent'] });
  },
});

const resolveModuleChat = () => config.adminChatId || store.getJson('control:ownerChatId') || store.getJson('last_chat_id');
const rpc = createModuleRpcServer({ store, log, maxConcurrency: config.modules.rpcMaxConcurrency,
  defaultTimeoutMs: config.modules.rpcTimeoutMs, completeAi: createDefaultCompleteAi({ config, createMessage, runCliAgent }) });
const moduleDeps = { store, log, deliver: sendRichReply, resolveChatId: resolveModuleChat, bindReply: bindModuleReply };
const modules = createModuleHost({ ...moduleDeps, configPath: config.modules.configPath,
  dataRoot: path.join(config.dataDir, 'modules'), sendText, rpc, runner: createModuleRunner({ rpc, log }),
  outputPolicy: createModuleOutputPolicy(moduleDeps), reservedCommands: () => commands.reservedTriggers() });

const commands = createCommandRouter({
  modules,
  control,
  store,
  sendText,
  runTool,
  tasks,
  onceTasks,
  approvals,
  buildDailyJiraReport,
  startSelfEdit,
  confirmSelfEdit,
  getMcp: () => mcp,
  getWsHealthy: () => isWsHealthy(wsClient),
  startedAt: STARTED_AT,
});

/* ------------------------------------------------------------------ *
 * Message normalisation — one shape for both transports
 * ------------------------------------------------------------------ */
function fromWsEvent(raw) {
  // The SDK spreads header + event into one flat object, but accept the
  // nested shapes too so a protocol tweak can't silently break us.
  const event = raw?.event ?? raw ?? {};
  const message = event.message ?? raw?.message;
  if (!message) return null;
  const sender = event.sender ?? raw?.sender ?? {};

  return {
    messageId: message.message_id,
    eventId: raw?.event_id ?? raw?.header?.event_id ?? event.event_id,
    chatId: message.chat_id,
    chatType: message.chat_type,
    msgType: message.message_type,
    content: message.content,
    openId: sender?.sender_id?.open_id ?? sender?.sender_id,
    senderType: sender?.sender_type,
    createTime: Number(message.create_time) || 0,
    ...(message.parent_id ? { parentId: message.parent_id } : {}),
    ...(message.root_id ? { rootId: message.root_id } : {}),
  };
}

function extractText(msgType, content) {
  let obj;
  try {
    obj = JSON.parse(content || '{}');
  } catch {
    return '';
  }
  if (msgType === 'text') return obj.text ?? '';

  if (msgType === 'post') {
    const lines = [];
    for (const para of obj.content ?? []) {
      if (!Array.isArray(para)) continue;
      lines.push(
        para
          .map((el) => {
            if (el.tag === 'text' || el.tag === 'a') return el.text ?? el.href ?? '';
            if (el.tag === 'at') return `@${el.user_name ?? ''}`;
            return '';
          })
          .join(''),
      );
    }
    return [obj.title, ...lines].filter(Boolean).join('\n');
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * Reply pipeline (with optional live-progress Feishu card)
 * ------------------------------------------------------------------ */
async function respond(msg, text) {
  const { backend, model } = chatSettings(store, msg.chatId);
  const runId = store.startRun({ chatId: msg.chatId, agent: backend === 'llm' ? 'proxy' : backend, task: text });
  const started = Date.now();

  const progress = config.feishuUi.cardsEnabled ? createProgressCardController({ chatId: msg.chatId }) : null;
  const onProgress = progress
    ? (ev) => {
        if (ev.type !== 'tool_start') return;
        const prefix = ev.depth > 0 ? `[${ev.agentName}] ` : '';
        progress.push(`${prefix}调用 \`${ev.tool}\`…`);
      }
    : null;

  try {
    let result;
    if (backend !== 'llm') {
      progress?.push(`正在调用本地 \`${backend}\` CLI 处理…`);
      const sessionKey = `${backend}:session:${msg.chatId}`;
      const sessionId = store.getJson(sessionKey) || undefined;
      try {
        result = await runCliAgent({ backend, prompt: text, cwd: config.workspace, sessionId, model });
      } catch (err) {
        throw new Error(`${err.message}（可用 /agent 切换后端或 /model reset 恢复默认模型）`, { cause: err });
      }
      if (result.sessionId) store.setJson(sessionKey, result.sessionId);
    } else {
      if (!config.llm.apiKey) throw new Error('缺少 CVIAUTO_API_KEY，无法调用模型网关。可用 /agent grok 切换本机 CLI。');
      const history = store.history(msg.chatId);
      result = await runAgent({
        agentName: 'proxy',
        task: text,
        ctx: {
          chatId: msg.chatId,
          openId: msg.openId,
          chatType: msg.chatType, control,
          mcp,
          sendText,
          workspace: config.workspace,
          depth: 0,
          ...(model ? { model } : {}),
        },
        history,
        onProgress,
      });
    }

    const cardMessageId = await progress?.finalize();

    const reply = (result.text || '').trim() || '（这次没有产出内容，可以换个说法再问一次）';
    const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
    const footer = `${result.steps} 步 · ${elapsedSec}s · ${result.usage?.tokensIn ?? 0}→${result.usage?.tokensOut ?? 0} tok`;

    store.appendMessage(msg.chatId, 'user', text);
    store.appendMessage(msg.chatId, 'assistant', reply);
    const sentIds = await sendRichReply(msg.chatId, reply, {
      footer: result.steps > 1 ? footer : '',
      cardMessageId,
    });
    control.bindChat(msg, sentIds);
    store.finishRun(runId, { status: result.truncated ? 'truncated' : 'ok', reply, ...result.usage });
    await reactSettle(msg.messageId, msg.reactionId, true);

    log.info(
      `回复完成 ${msg.chatId} steps=${result.steps} in=${result.usage?.tokensIn ?? 0} out=${result.usage?.tokensOut ?? 0} cache=${result.usage?.cacheRead ?? 0}`,
    );
  } catch (err) {
    log.error('处理失败:', err?.stack ?? err);
    const cardMessageId = await progress?.finalize();
    const errMsg = `处理失败：${err?.message ?? err}`;
    await sendRichReply(msg.chatId, errMsg, { template: 'red', cardMessageId }).catch(() =>
      sendText(msg.chatId, errMsg).catch(() => {}),
    );
    store.finishRun(runId, { status: 'error', reply: String(err?.message ?? err) });
    await reactSettle(msg.messageId, msg.reactionId, false);
  }
}

/* ------------------------------------------------------------------ *
 * Shared inbound handler (WebSocket event or polled message)
 * ------------------------------------------------------------------ */
async function handleIncoming(msg, source = 'ws') {
  if (!msg) return;
  if (msg.senderType === 'app') return; // never answer ourselves

  if (!msg.chatId || !msg.chatType || !msg.openId) return;
  if (msg.chatType !== 'p2p' && !config.security.allowedChatIds.includes(msg.chatId)) {
    log.info(`非私聊且未授权，忽略 chat=${msg.chatId} type=${msg.chatType}`);
    return;
  }
  if (config.security.allowedOpenIds.length && !config.security.allowedOpenIds.includes(msg.openId)) {
    log.warn(`未授权用户 ${msg.openId}（chat=${msg.chatId}），已忽略`);
    return;
  }
  if (source === 'ws') rememberChatMode(store, msg);
  const authorized = control.authorized(msg);
  if (source === 'poll' && !authorized) return;
  const dedupeKey = msg.messageId || msg.eventId;
  if (!store.markEvent(dedupeKey)) {
    log.debug(`重复消息，忽略（${dedupeKey} via ${source}）`);
    return;
  }

  const text = extractText(msg.msgType, msg.content).trim();
  if (!text) {
    await sendText(msg.chatId, `目前只处理文本消息（收到的是 ${msg.msgType}）。`);
    return;
  }

  if (!authorized) {
    if (/^\/(?:whoami|id|help)$/i.test(text)) await commands.dispatch(msg, text);
    else await sendText(msg.chatId, '⛔ 仅授权私聊可用，请用 /whoami 获取身份并在本机配置 ADMIN_OPEN_IDS。');
    return;
  }
  store.setJson('last_chat_id', msg.chatId);
  log.info(`收到消息[${source}] chat=${msg.chatId} open=${msg.openId} len=${text.length}`);

  // Instant acknowledgement, in place, on the user's own message.
  msg.reactionId = await reactWorking(msg.messageId);

  let handled;
  try {
    // Quoted prose (including bare-word aliases) belongs to its original agent.
    // Only explicit slash commands may override that binding.
    const quoted = resolveReplyBinding(store, msg);
    if (quoted?.error) {
      await sendText(msg.chatId, quoted.error);
      await reactSettle(msg.messageId, msg.reactionId, true);
      return;
    }
    const main = /^\/chat\s+/i.test(text);
    if (quoted?.type === 'module' && !text.startsWith('/')) handled = modules.handleReply(msg, quoted, text);
    else if (quoted && !text.startsWith('/')) handled = await control.route(msg, text);
    else if (!main) handled = await commands.dispatch(msg, text) || await control.route(msg, text);
  } catch (err) {
    log.error('命令处理异常:', err?.stack ?? err);
    await sendText(msg.chatId, '处理失败，请先检查 /status，避免重复发送指令。').catch(() => {});
    await reactSettle(msg.messageId, msg.reactionId, false);
    return;
  }
  if (handled) {
    await reactSettle(msg.messageId, msg.reactionId, true);
    return;
  }

  enqueue(msg.chatId, () => respond(msg, text.replace(/^\/chat\s+/i, ''))).catch((err) =>
    log.error('队列任务异常:', err?.stack ?? err),
  );
}

async function onWsEvent(raw) {
  const msg = fromWsEvent(raw);
  if (!msg) {
    log.debug('无法解析的事件:', JSON.stringify(raw).slice(0, 300));
    return;
  }
  await handleIncoming(msg, 'ws');
}

/* ------------------------------------------------------------------ *
 * Bootstrap
 * ------------------------------------------------------------------ */
function knownChats() {
  return [
    ownerChat,
    config.adminChatId,
    ...config.security.allowedChatIds,
    store.getJson('last_chat_id'),
  ].filter(Boolean);
}

function runRetentionPrune() {
  modules.prune();
  const now = Date.now();
  const pruned = store.prune({
    seenBeforeMs: now - config.retention.seenEventsDays * 86_400_000,
    runsBeforeMs: now - config.retention.runsDays * 86_400_000,
    approvalsBeforeMs: now - config.retention.seenEventsDays * 86_400_000,
    now,
  });
  if (pruned.seen || pruned.runs || pruned.approvals || pruned.expired) {
    log.info(`SQLite 定期清理完成：seen=${pruned.seen} runs=${pruned.runs} approvals=${pruned.approvals} expired=${pruned.expired}`);
  }
}

async function main() {
  assertConfig();
  log.info(`启动 deputy-agent，默认后端 ${config.backend}，模型 ${defaultModelFor(config.backend) || 'CLI 默认模型'} @ ${config.workspace}`);
  if (!config.security.adminOpenIds.length && !ownerChat) {
    log.warn('未配置控制权限，仅提供 /whoami 和 /help。请配置 ADMIN_OPEN_IDS。');
  }

  // A boot that never marked itself healthy is the real crash signal; ordinary
  // restarts (updates, reboots) always reach the healthy mark and must not
  // trip this.
  if (store.countUnhealthyBootsSince(Date.now() - 120_000) >= 3) {
    log.error('启动风暴：2 分钟内 3 次没能起健康，已关闭自改并保留现场');
    store.setJson('selfedit:enabled', false);
  }
  const bootId = store.recordBoot({ pid: process.pid, version: headCommit() });

  await modules.start();
  setInterval(() => modules.tick(), 5000).unref();
  runRetentionPrune();
  setInterval(runRetentionPrune, 6 * 3_600_000).unref?.();

  mcp = await connectAll(config.mcp);
  if (config.ws.enabled) {
    wsClient = startEventStream(onWsEvent);
  } else {
    log.warn('长连接已禁用（WS_ENABLED=0），仅靠轮询收消息');
  }
  startPoller({
    onMessage: (m) => handleIncoming(m, 'poll'),
    chats: knownChats(),
    isPrimaryHealthy: () => isWsHealthy(wsClient),
  });
  const runDailyReport = createDailyReportJob({
    buildReport: ({ chatId }) => buildDailyJiraReport({ mcp, sendText, chatId }),
    sendText,
    resolveChatId: () => config.adminChatId || store.getJson('last_chat_id'),
  });

  if (config.schedule.enabled) {
    const recovered = onceTasks.recoverStale();
    log.info(
      `一次性任务已启用：补发宽限 ${Math.round(config.schedule.onceGraceMs / 60_000)} 分钟` +
        (recovered ? `，回收 ${recovered} 条中断任务（按已发送处理）` : ''),
    );
  }

  startScheduler(runDailyReport, {
    once: {
      tick: () =>
        onceTasks.runDue({
          send: sendText,
          resolveChatId: () => config.adminChatId || store.getJson('last_chat_id'),
        }),
    },
  });

  control.migrate(ownerChat);
  const observe = () => control.tick({ runTimers: false });
  const runTimers = () => control.schedules.tick().catch(err => log.warn('周期巡检异常:', err.message));
  setInterval(observe, 5000).unref();
  setInterval(runTimers, 5000).unref();
  void observe().then(runTimers);

  store.markBootHealthy(bootId);
  log.info(`deputy-agent 就绪（boot #${bootId}）`);

  // Report how the last self-edit ended — success or automatic rollback.
  const announced = new Set();
  const reportPending = () => {
    for (const rec of store.pendingSelfeditNotices()) {
      if (announced.has(rec.id)) continue;
      const target = config.adminChatId || store.getJson('last_chat_id');
      if (!target) return;
      announced.add(rec.id);
      const applied = rec.status === 'applied';
      const text = applied
        ? `✅ 自改 #${rec.id} 已生效\n版本 ${rec.head_after ?? '?'}\n${rec.diff_stat ?? ''}`
        : `⚠️ 自改 #${rec.id} 已回滚\n新版本没能在 25 秒内起来，已退回 ${rec.head_before}\n改动留在 state/selfedit/ 的补丁里`;
      sendText(target, text)
        .then(() => store.markSelfeditNotified(rec.id))
        .catch((err) => log.warn('自改结果上报失败:', err?.message ?? err));
    }
  };
  reportPending();
  setTimeout(reportPending, 4000);
  setTimeout(reportPending, 10_000).unref?.();
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log.info(`收到 ${sig}，正在退出…`);
    try {
      wsClient?.close?.({ force: true });
    } catch {
      /* ignore */
    }
    stopScheduler();
    modules.stop();
    store.close();
    process.exit(0);
  });
}

process.on('unhandledRejection', (err) => log.error('未捕获的 Promise 拒绝:', err?.stack ?? err));
process.on('uncaughtException', (err) => log.error('未捕获异常:', err?.stack ?? err));

main().catch((err) => {
  log.error('启动失败:', err?.stack ?? err);
  process.exit(1);
});
