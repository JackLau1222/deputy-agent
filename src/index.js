import { config, assertConfig } from './config.js';
import { log } from './log.js';
import { connectAll } from './mcp.js';
import { startEventStream, sendText, isWsHealthy, reactWorking, reactSettle } from './feishu.js';
import { store } from './store.js';
import { enqueue } from './queue.js';
import { runAgent } from './agent-loop.js';
import { startScheduler, stopScheduler } from './scheduler.js';
import { buildDailyJiraReport } from './daily-report.js';
import { createDailyReportJob } from './daily-job.js';
import { startPoller } from './poller.js';
import { listSessions, sessionLabel, resolveSession } from './dsh.js';
import { startWatcher, addWatch, removeWatch, watchedSessions } from './watcher.js';
import { parseSpawnArgs, SPAWN_USAGE } from './spawn-command.js';
import { runTool } from './tools.js';

let mcp;
let wsClient;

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
 * Reply pipeline
 * ------------------------------------------------------------------ */
async function respond(msg, text) {
  const runId = store.startRun({ chatId: msg.chatId, agent: 'proxy', task: text });

  try {
    const history = store.history(msg.chatId);
    const result = await runAgent({
      agentName: 'proxy',
      task: text,
      ctx: {
        chatId: msg.chatId,
        openId: msg.openId,
        mcp,
        sendText,
        workspace: config.workspace,
        depth: 0,
      },
      history,
    });

    const reply = (result.text || '').trim() || '（这次没有产出内容，可以换个说法再问一次）';

    store.appendMessage(msg.chatId, 'user', text);
    store.appendMessage(msg.chatId, 'assistant', reply);
    await sendText(msg.chatId, reply);
    store.finishRun(runId, { status: 'ok', reply, ...result.usage });
    await reactSettle(msg.messageId, msg.reactionId, true);

    log.info(
      `回复完成 ${msg.chatId} steps=${result.steps} in=${result.usage?.tokensIn ?? 0} out=${result.usage?.tokensOut ?? 0}`,
    );
  } catch (err) {
    log.error('处理失败:', err?.stack ?? err);
    await sendText(msg.chatId, `处理失败：${err?.message ?? err}`).catch(() => {});
    store.finishRun(runId, { status: 'error', reply: String(err?.message ?? err) });
    await reactSettle(msg.messageId, msg.reactionId, false);
  }
}

async function handleCommand(msg, text) {
  const cmd = text.trim().toLowerCase();

  if (cmd === '/reset' || cmd === '重置' || cmd === '清空上下文') {
    store.clearHistory(msg.chatId);
    await sendText(msg.chatId, '已清空本会话的对话上下文。');
    return true;
  }

  if (cmd === '/whoami' || cmd === '/id') {
    await sendText(msg.chatId, `open_id: ${msg.openId}\nchat_id: ${msg.chatId}\nchat_type: ${msg.chatType}`);
    return true;
  }

  const parts = text.trim().split(/\s+/);
  const spawnHead = (parts[0] || '').toLowerCase();

  if (spawnHead === '/new' || spawnHead === '新开') {
    const rest = parts.slice(1).join(' ');
    const parsed = parseSpawnArgs(rest);
    if (parsed.error) {
      await sendText(msg.chatId, `${parsed.error}\n\n${SPAWN_USAGE}`);
      return true;
    }

    await sendText(
      msg.chatId,
      `好的，正在 herdr 起一个 agent 跑：${parsed.task.slice(0, 80)}\n约 20 秒起好，好了我再发你 pane。`,
    );

    // Fire and forget: the spawn takes ~20s and must not block the queue.
    runTool('spawn_agent', parsed, { chatId: msg.chatId })
      .then(async (res) => {
        if (res?.ok) {
          const lines = [
            `✅ 已起好：${res.name}`,
            `pane ${res.paneId}${res.tabId ? ` · tab ${res.tabId}` : ''}`,
            res.cwd ? `目录 ${res.cwd}` : '目录 (herdr 默认)',
            '',
            `看进展：herdr agent get ${res.paneId}`,
            `跑完后我会收到通知（自动监听已生效）`,
          ];
          await sendText(msg.chatId, lines.join('\n'));
          try {
            const { listSessions } = await import('./dsh.js');
            const { addWatch } = await import('./watcher.js');
            const live = listSessions().find((s) => s.cwd && res.cwd && s.cwd === res.cwd);
            if (live) addWatch(live);
          } catch {
            /* watching is best-effort */
          }
        } else {
          await sendText(msg.chatId, `❌ 起 agent 失败：${res?.error ?? '未知错误'}`);
        }
      })
      .catch((err) => {
        log.error('/new 执行失败:', err?.stack ?? err);
        sendText(msg.chatId, `❌ 起 agent 失败：${err?.message ?? err}`).catch(() => {});
      });

    return true;
  }


  const head = (parts[0] || '').toLowerCase();

  if (head === '/watch' || head === '盯' || head === '/unwatch' || head === '别盯') {
    const ref = parts.slice(1).join(' ').trim();
    const removing = head === '/unwatch' || head === '别盯';

    if (!ref) {
      const ids = watchedSessions();
      if (!ids.length) {
        await sendText(msg.chatId, '目前没有盯任何会话。\n用法：`/watch herdr` 或 `/watch VQC0901`');
        return true;
      }
      const live = new Map(listSessions().map((s) => [s.sessionId, s]));
      const lines = [`正在盯 ${ids.length} 个会话：`, ''];
      for (const id of ids) {
        const s = live.get(id);
        lines.push(s ? `· ${sessionLabel(s)}` : `· ${id.slice(0, 8)}（已不在运行）`);
      }
      lines.push('', '取消：`/unwatch <同上的目录名>`');
      await sendText(msg.chatId, lines.join('\n'));
      return true;
    }

    const found = resolveSession(ref);
    if (found.error) {
      const cands = (found.sessions ?? []).map(sessionLabel);
      await sendText(
        msg.chatId,
        cands.length ? `${found.error}\n\n${cands.join('\n')}` : found.error,
      );
      return true;
    }

    if (removing) {
      removeWatch(found.session.sessionId);
      await sendText(msg.chatId, `已取消监听：${sessionLabel(found.session)}`);
    } else {
      addWatch(found.session);
      await sendText(
        msg.chatId,
        `已盯住：${sessionLabel(found.session)}\n它每跑完一轮我就给你推一条消息（含用时、工具调用数、最后的回复）。`,
      );
    }
    return true;
  }

  if (cmd === '/agents' || cmd === '会话' || cmd === 'agents') {
    const sessions = listSessions();
    if (!sessions.length) {
      await sendText(msg.chatId, '当前没有正在运行的 dsh 会话。');
      return true;
    }
    const lines = [`共 ${sessions.length} 个会话在跑：`, ''];
    for (const s of sessions) lines.push(`· ${sessionLabel(s)}`);
    lines.push('', '想看某个的进展：说「看下 <目录名> 在干什么」');
    await sendText(msg.chatId, lines.join('\n'));
    return true;
  }

  if (cmd === '/report' || cmd === '日报') {
    await sendText(msg.chatId, '正在生成 Jira 日报，稍等…');
    const { text: report, stats } = await buildDailyJiraReport({ mcp, sendText, chatId: msg.chatId });
    await sendText(msg.chatId, report);
    log.info('手动日报已发送', JSON.stringify(stats));
    return true;
  }

  if (cmd === '/help' || cmd === '/?' || cmd === '帮助') {
    await sendText(
      msg.chatId,
      [
        '我支持这些用法：',
        '· 直接说需求，例如「查一下我未解决的 Jira 问题」「C2600051-2559 卡在哪」',
        '· /agents —— 列出本机正在跑的 agent 会话',
        '· /new <任务> —— 在 herdr 新开一个 agent 跑这项任务',
        '· /report —— 立刻生成一次 Jira 日报（不等定时）',
        '· /reset —— 清空本会话上下文',
        '· /watch <目录名> —— 盯住某个会话，它跑完一轮就推消息给你',
        '· /unwatch <目录名> —— 取消监听',
        '· /whoami —— 查看当前 open_id / chat_id',
        '',
        `定时巡检：每天 ${config.schedule.jiraDailyTime} 自动推 Jira 日报`,
      ].join('\n'),
    );
    return true;
  }

  return false;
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
    handled = await handleCommand(msg, text);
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
 * Scheduled job
 * ------------------------------------------------------------------ */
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

async function main() {
  assertConfig();
  log.info(`启动 deputy-agent，模型 ${config.llm.model} @ ${config.llm.baseUrl}`);
  if (!config.security.allowedOpenIds.length) {
    log.warn('ALLOWED_OPEN_IDS 未配置：当前会接受任意私聊用户。建议补上白名单。');
  }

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
  startScheduler(runDailyReport);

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

  log.info('deputy-agent 就绪');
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
    process.exit(0);
  });
}

process.on('unhandledRejection', (err) => log.error('未捕获的 Promise 拒绝:', err?.stack ?? err));
process.on('uncaughtException', (err) => log.error('未捕获异常:', err?.stack ?? err));

main().catch((err) => {
  log.error('启动失败:', err?.stack ?? err);
  process.exit(1);
});
