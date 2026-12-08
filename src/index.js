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
import { createOnceTaskRegistry } from './once-tasks.js';
import { startPoller } from './poller.js';
import { listSessions, sessionLabel, resolveSession } from './dsh.js';
import { startWatcher, addWatch, removeWatch, watchedSessions } from './watcher.js';
import { parseSpawnArgs, SPAWN_USAGE } from './spawn-command.js';
import { runTool, tasks } from './tools.js';
import { startTaskWatch } from './taskwatch.js';
import { formatDuration, shortenPath } from './tasks.js';
import { startSelfEdit, confirmSelfEdit, headCommit } from './selfedit/run.js';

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
    store.finishRun(runId, { status: result.truncated ? 'truncated' : 'ok', reply, ...result.usage });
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

  if (spawnHead === '/selfedit' || spawnHead === '/se') {
    const args = parts.slice(1);
    const sub = (args[0] || '').toLowerCase();
    const enabledNow = store.getJson('selfedit:enabled', config.selfedit.enabled);

    if (sub === 'status') {
      const rows = store.listSelfedit(8);
      if (!rows.length) {
        await sendText(msg.chatId, '还没有自改记录。');
        return true;
      }
      const lines = [`自改开关：${enabledNow ? '开' : '关'}`, ''];
      for (const r of rows) {
        lines.push(`#${r.id} ${String(r.status).padEnd(16)} ${String(r.request).slice(0, 34)}  ${r.diff_stat ?? ''}`);
      }
      await sendText(msg.chatId, lines.join('\n'));
      return true;
    }

    if (sub === 'on' || sub === 'off') {
      store.setJson('selfedit:enabled', sub === 'on');
      await sendText(msg.chatId, `自改已${sub === 'on' ? '开启' : '关闭'}。`);
      return true;
    }

    if (sub === 'confirm') {
      const explicit = Number(args[1]);
      const rec = Number.isInteger(explicit) && explicit > 0 ? store.getSelfedit(explicit) : store.latestSelfedit();
      if (!rec || rec.status !== 'awaiting_confirm') {
        await sendText(msg.chatId, `没有待生效的自改（最新状态：${rec?.status ?? '无'}）。`);
        return true;
      }
      const res = confirmSelfEdit(rec.id);
      if (!res.ok) {
        await sendText(msg.chatId, `没法重启：${res.reason}`);
        return true;
      }
      await sendText(msg.chatId, `正在重启生效（#${rec.id}）…\n服务会断几秒，起来后我会主动告诉你结果。`);
      return true;
    }

    if (!args.length) {
      await sendText(
        msg.chatId,
        [
          '用法：',
          '· /selfedit <需求> —— 让我改自己的源码并跑验证',
          '· /selfedit confirm [编号] —— 重启生效（默认不自动重启）',
          '· /selfedit status —— 看最近的自改记录',
          '· /selfedit on | off —— 开关',
          '',
          `限制：只改 ${config.selfedit.allowPaths.join(' ')}；单次 ≤${config.selfedit.maxLines} 行 / ≤${config.selfedit.maxFiles} 文件；每小时 ≤${config.selfedit.maxPerHour} 次`,
        ].join('\n'),
      );
      return true;
    }

    if (!enabledNow) {
      await sendText(msg.chatId, '自改功能当前关闭。发 `/selfedit on` 打开。');
      return true;
    }

    const request = args.join(' ');
    await sendText(msg.chatId, `收到，开始自改：${request.slice(0, 60)}\n改代码 + 跑 verify，大概 1–3 分钟，好了我发结果给你。`);

    startSelfEdit({
      request,
      ctx: { chatId: msg.chatId, openId: msg.openId, mcp, sendText, workspace: config.workspace },
    })
      .then(async (res) => {
        if (!res.ok) {
          const tail = (res.verifyTail ?? '').split('\n').slice(-12).join('\n');
          await sendText(msg.chatId, `❌ 自改 #${res.id ?? '?'} 没成：${res.reason}${tail ? `\n\n${tail}` : ''}`);
          return;
        }
        const lines = [
          `✅ 自改 #${res.id} 验证通过`,
          `改动：${res.diffStat}`,
          `文件：${res.files.slice(0, 6).join(', ')}`,
        ];
        if (res.summary) lines.push('', `说明：${res.summary.slice(0, 400)}`);
        lines.push('', `要生效请回：/selfedit confirm ${res.id}`, '（默认不自动重启）');
        await sendText(msg.chatId, lines.join('\n'));
      })
      .catch((err) => {
        log.error('/selfedit 失败:', err?.stack ?? err);
        sendText(msg.chatId, `❌ 自改异常：${err?.message ?? err}`).catch(() => {});
      });

    return true;
  }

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
    // The task row is written by the tool, so "will notify you" is only ever
    // said when a supervisor will actually be watching it.
    runTool('spawn_agent', { ...parsed, cwd: parsed.cwd || config.workspace }, { chatId: msg.chatId })
      .then(async (res) => {
        if (res?.ok && res.taskId) {
          const lines = [
            `✅ 已起好：${res.name}`,
            `任务 #${res.taskId} · pane ${res.paneId}${res.tabId ? ` · tab ${res.tabId}` : ''}`,
            `目录 ${res.cwd}`,
            '',
            '跑完我会把结论推给你；中途看进度发 `/tasks`。',
          ];
          await sendText(msg.chatId, lines.join('\n'));
        } else if (res?.ok) {
          await sendText(
            msg.chatId,
            `⚠️ agent 起来了（${res.paneId}），但没能登记任务，所以不会自动通知。\n看进展：herdr agent get ${res.paneId}`,
          );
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

  if (head === '/tasks') {
    const rows = tasks.recent(10);
    if (!rows.length) {
      await sendText(msg.chatId, '还没有派过后台任务。用 `/new <任务>` 或让我 spawn 一个。');
      return true;
    }
    const lines = ['后台任务（最近 10 个）：', ''];
    for (const t of rows) {
      const age = formatDuration(Date.now() - Number(t.created_at));
      const mark = t.status === 'running' ? '▶' : t.status === 'done' ? '✅' : '⚠️';
      lines.push(`${mark} #${t.id} ${t.name ?? ''} · ${t.status} · ${age}`);
      if (t.artifact) lines.push(`   产物 ${t.artifact}`);
    }
    lines.push('', '详情：`/task <id>`');
    await sendText(msg.chatId, lines.join('\n'));
    return true;
  }

  if (head === '/task') {
    const id = Number(parts[1]);
    const t = Number.isInteger(id) ? tasks.get(id) : null;
    if (!t) {
      await sendText(msg.chatId, '用法：`/task <id>`（id 从 `/tasks` 里看）');
      return true;
    }
    const lines = [
      `任务 #${t.id} · ${t.name ?? ''}`,
      `状态 ${t.status} · ${formatDuration(Date.now() - Number(t.created_at))}`,
      `pane ${t.pane_id ?? '?'} · 目录 ${shortenPath(t.cwd)}`,
      '',
      `原任务：${String(t.task ?? '').slice(0, 500)}`,
    ];
    if (t.result) lines.push('', `结论：${String(t.result).slice(0, 1200)}`);
    await sendText(msg.chatId, lines.join('\n'));
    return true;
  }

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
        '· /new <任务> —— 在 herdr 新开一个 agent 跑这项任务（跑完自动通知）',
        '· /tasks —— 看派出去的后台任务',
        '· /task <id> —— 看某个任务的详情与结论',
        '· /selfedit <需求> —— 改我自己的源码并跑验证（confirm 才重启）',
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

  // A boot that never marked itself healthy is the real crash signal; ordinary
  // restarts (updates, reboots) always reach the healthy mark and must not
  // trip this.
  if (store.countUnhealthyBootsSince(Date.now() - 120_000) >= 3) {
    log.error('启动风暴：2 分钟内 3 次没能起健康，已关闭自改并保留现场');
    store.setJson('selfedit:enabled', false);
  }
  const bootId = store.recordBoot({ pid: process.pid, version: headCommit() });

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

  // One-off reminders share the scheduler tick but keep their own persisted
  // state, so the daily job above is completely unaffected by them.
  const onceTasks = createOnceTaskRegistry(store, { graceMs: config.schedule.onceGraceMs });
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
  // The updater flips the status only after it has seen our healthy boot, so
  // the first pass can legitimately find nothing; keep checking briefly.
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
    process.exit(0);
  });
}

process.on('unhandledRejection', (err) => log.error('未捕获的 Promise 拒绝:', err?.stack ?? err));
process.on('uncaughtException', (err) => log.error('未捕获异常:', err?.stack ?? err));

main().catch((err) => {
  log.error('启动失败:', err?.stack ?? err);
  process.exit(1);
});
