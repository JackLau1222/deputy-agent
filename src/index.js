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
import { startPoller } from './poller.js';
import { startWatcher } from './watcher.js';
import { runTool, tasks, onceTasks } from './tools.js';
import { approvals } from './approvals.js';
import { startTaskWatch } from './taskwatch.js';
import { startSelfEdit, confirmSelfEdit, headCommit } from './selfedit/run.js';
import { createCommandRouter } from './commands.js';

let mcp = {};
let wsClient;
const STARTED_AT = Date.now();

const commands = createCommandRouter({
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
    await sendRichReply(msg.chatId, reply, {
      footer: result.steps > 1 ? footer : '',
      cardMessageId,
    });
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

  const dedupeKey = msg.messageId || msg.eventId;
  if (!store.markEvent(dedupeKey)) {
    log.debug(`重复消息，忽略（${dedupeKey} via ${source}）`);
    return;
  }

  if (msg.chatType !== 'p2p' && !config.security.allowedChatIds.includes(msg.chatId)) {
    log.info(`非私聊且未授权，忽略 chat=${msg.chatId} type=${msg.chatType}`);
    return;
  }
  if (config.security.allowedOpenIds.length && !config.security.allowedOpenIds.includes(msg.openId)) {
    log.warn(`未授权用户 ${msg.openId}（chat=${msg.chatId}），已忽略`);
    return;
  }

  const text = extractText(msg.msgType, msg.content).trim();
  if (!text) {
    await sendText(msg.chatId, `目前只处理文本消息（收到的是 ${msg.msgType}）。`);
    return;
  }

  store.setJson('last_chat_id', msg.chatId);
  log.info(`收到消息[${source}] chat=${msg.chatId} open=${msg.openId} len=${text.length}`);

  // Instant acknowledgement, in place, on the user's own message.
  msg.reactionId = await reactWorking(msg.messageId);

  let handled;
  try {
    handled = await commands.dispatch(msg, text);
  } catch (err) {
    log.error('命令处理异常:', err?.stack ?? err);
    await reactSettle(msg.messageId, msg.reactionId, false);
    return;
  }
  if (handled) {
    await reactSettle(msg.messageId, msg.reactionId, true);
    return;
  }

  enqueue(msg.chatId, () => respond(msg, text)).catch((err) =>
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
    config.adminChatId,
    ...config.security.allowedChatIds,
    store.getJson('last_chat_id'),
  ].filter(Boolean);
}

function runRetentionPrune() {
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
  if (!config.security.allowedOpenIds.length) {
    log.warn('ALLOWED_OPEN_IDS 未配置：当前会接受任意私聊用户。建议补上白名单。');
  }

  // A boot that never marked itself healthy is the real crash signal; ordinary
  // restarts (updates, reboots) always reach the healthy mark and must not
  // trip this.
  if (store.countUnhealthyBootsSince(Date.now() - 120_000) >= 3) {
    log.error('启动风暴：2 分钟内 3 次没能起健康，已关闭自改并保留现场');
    store.setJson('selfedit:enabled', false);
  }
  const bootId = store.recordBoot({ pid: process.pid, version: headCommit() });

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

  startWatcher({
    notify: async (text) => {
      const target = config.adminChatId || store.getJson('last_chat_id');
      if (!target) {
        log.warn('没有可投递的会话，跳过会话通知');
        return;
      }
      await sendText(target, text);
    },
  });

  startTaskWatch({
    tasks,
    notify: async (chatId, text) => {
      const target = chatId || config.adminChatId || store.getJson('last_chat_id');
      if (!target) {
        log.warn('没有可投递的会话，跳过任务通知');
        return;
      }
      await sendText(target, text);
    },
  });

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
