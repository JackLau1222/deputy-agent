import { config } from './config.js';
import { log } from './log.js';
import { listSessions, sessionLabel, resolveSession } from './dsh.js';
import { addWatch, removeWatch, watchedSessions } from './watcher.js';
import { parseSpawnArgs, SPAWN_USAGE } from './spawn-command.js';
import { formatDuration, shortenPath } from './tasks.js';
import { formatLocalDateTime, parseLocalDateTime } from './once-tasks.js';
import { describeToolAction } from './approvals.js';

/**
 * Modular, dependency-injected slash-command router.
 *
 * Every command is registered with its aliases, usage line, and handler so
 * `/help` is always generated from the single source of truth and commands
 * can be unit-tested without Feishu or a live daemon.
 */

const REMIND_USAGE = [
  '用法：',
  '· /remind <YYYY-MM-DD HH:MM> <提醒内容>',
  '· /reminders [all]        查看待触发（或全部）提醒',
  '· /unremind <id>          取消一条待触发提醒',
].join('\n');

const approvalArgs = (args) => args.length === 1 && /^[0-9a-z]{6}$/i.test(args[0]);
const toolFailed = (r) => Boolean(r && (r.error || r.ok === false || r.isError === true));
const reminderScope = (msg) => ({
  chatId: msg.chatId,
  includeNull: Boolean(msg.chatId && msg.chatId === config.adminChatId),
});

function approvalReason(id, verdict) {
  const reasonMap = {
    'not-found': `没有找到审批单 \`${id}\``,
    'wrong-chat': `审批单 \`${id}\` 不属于当前会话`,
    'wrong-user': `审批单 \`${id}\` 只能由发起人处理`,
    'invalid-input': `审批单 \`${id}\` 的操作内容无效，请重新发起`,
    expired: `审批单 \`${id}\` 已过期，请重新发起操作`,
    'not-pending': `审批单 \`${id}\` 已处理（状态：${verdict.record?.status ?? '?'}）`,
    raced: `审批单 \`${id}\` 已被并发处理`,
  };
  return reasonMap[verdict.reason] ?? verdict.reason;
}

export function createCommandRouter(deps) {
  const {
    store,
    sendText,
    runTool,
    tasks,
    onceTasks,
    approvals,
    buildDailyJiraReport,
    startSelfEdit,
    confirmSelfEdit,
    getMcp = () => ({}),
    getWsHealthy = () => false,
    isAdmin = (msg) => config.security.adminOpenIds.includes(msg.openId),
    startedAt = Date.now(),
  } = deps;

  const catalog = [
    {
      name: '/agents',
      aliases: ['会话', 'agents'],
      exact: true,
      help: '/agents —— 列出本机正在跑的 agent 会话',
      async run({ msg }) {
        const sessions = listSessions();
        if (!sessions.length) {
          await sendText(msg.chatId, '当前没有正在运行的 dsh 会话。');
          return;
        }
        const lines = [`共 ${sessions.length} 个会话在跑：`, ''];
        for (const s of sessions) lines.push(`· ${sessionLabel(s)}`);
        lines.push('', '想看某个的进展：说「看下 <目录名> 在干什么」');
        await sendText(msg.chatId, lines.join('\n'));
      },
    },
    {
      name: '/new',
      aliases: ['新开'],
      bareArgs: (args) => args.length > 0,
      help: '/new <任务> —— 在 herdr 新开一个 agent 跑这项任务（跑完自动通知）',
      async run({ msg, args }) {
        const parsed = parseSpawnArgs(args.join(' '));
        if (parsed.error) {
          await sendText(msg.chatId, `${parsed.error}\n\n${SPAWN_USAGE}`);
          return;
        }

        await sendText(
          msg.chatId,
          `好的，正在 herdr 起一个 agent 跑：${parsed.task.slice(0, 80)}\n约 20 秒起好，好了我再发你 pane。`,
        );

        // Fire and forget: spawn_agent is async so it never blocks the event loop or queue.
        runTool('spawn_agent', { ...parsed, cwd: parsed.cwd || config.workspace }, {
          chatId: msg.chatId, openId: msg.openId, bypassApproval: ['spawn_agent'],
        })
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
      },
    },
    {
      name: '/tasks',
      aliases: [],
      help: '/tasks —— 看派出去的后台任务',
      async run({ msg }) {
        const rows = tasks.recent(10);
        if (!rows.length) {
          await sendText(msg.chatId, '还没有派过后台任务。用 `/new <任务>` 或让我 spawn 一个。');
          return;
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
      },
    },
    {
      name: '/task',
      aliases: [],
      help: '/task <id> —— 看某个任务的详情与结论',
      async run({ msg, args }) {
        const id = Number(args[0]);
        const t = Number.isInteger(id) ? tasks.get(id) : null;
        if (!t) {
          await sendText(msg.chatId, '用法：`/task <id>`（id 从 `/tasks` 里看）');
          return;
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
      },
    },
    {
      name: '/remind',
      aliases: ['提醒'],
      bareArgs: (args) => args.length >= 3 && !parseLocalDateTime(`${args[0]} ${args[1]}`).error,
      help: '/remind <YYYY-MM-DD HH:MM> <内容> —— 登记一次性定时提醒',
      async run({ msg, args }) {
        if (args.length < 3) {
          await sendText(msg.chatId, REMIND_USAGE);
          return;
        }
        const at = `${args[0]} ${args[1]}`;
        const parsed = parseLocalDateTime(at);
        if (parsed.error) {
          await sendText(msg.chatId, `❌ ${parsed.error}\n\n${REMIND_USAGE}`);
          return;
        }
        const text = args.slice(2).join(' ').trim();
        if (!text) {
          await sendText(msg.chatId, `❌ 提醒内容不能为空\n\n${REMIND_USAGE}`);
          return;
        }
        const row = onceTasks.add({ at: parsed.ms, text, chatId: msg.chatId });
        const warning = config.schedule.enabled ? '' : '\n⚠️ 当前 SCHEDULE_ENABLED=0，提醒已落库但定时投递已禁用';
        await sendText(
          msg.chatId,
          `✅ 已登记提醒 \`${row.id}\`\n时间：${formatLocalDateTime(row.due_at)}\n内容：${row.text}\n取消：\`/unremind ${row.id}\`${warning}`,
        );
      },
    },
    {
      name: '/reminders',
      aliases: ['提醒列表'],
      help: '/reminders [all] —— 查看待触发（或全部）提醒',
      async run({ msg, args }) {
        const showAll = (args[0] || '').toLowerCase() === 'all';
        const scope = reminderScope(msg);
        const rows = showAll ? onceTasks.all(30, scope) : onceTasks.pending(30, scope);
        if (!rows.length) {
          await sendText(msg.chatId, showAll ? '还没有任何提醒记录。' : '当前没有待触发的提醒。');
          return;
        }
        const lines = [`一次性提醒（${showAll ? '全部' : '待触发'}，共 ${rows.length} 条）：`, ''];
        for (const r of rows) {
          lines.push(`· \`${r.id}\` ${formatLocalDateTime(r.due_at)} [${r.status}] ${String(r.text).slice(0, 60)}`);
        }
        lines.push('', '取消：`/unremind <id>`');
        await sendText(msg.chatId, lines.join('\n'));
      },
    },
    {
      name: '/unremind',
      aliases: ['取消提醒'],
      help: '/unremind <id> —— 取消待触发提醒',
      async run({ msg, args }) {
        const id = (args[0] || '').trim();
        if (!id) {
          await sendText(msg.chatId, '用法：`/unremind <id>`（id 从 `/reminders` 里看）');
          return;
        }
        const res = onceTasks.cancel(id, reminderScope(msg));
        if (res.ok) {
          await sendText(msg.chatId, `✅ 已取消提醒 \`${res.task.id}\`（原定 ${formatLocalDateTime(res.task.due_at)}）`);
        } else if (res.reason === 'not-found') {
          await sendText(msg.chatId, `❌ 没有找到提醒 \`${id}\``);
        } else {
          await sendText(msg.chatId, `❌ 无法取消 \`${id}\`（当前状态：${res.task?.status ?? res.reason}）`);
        }
      },
    },
    {
      name: '/approvals',
      aliases: ['待审批'],
      help: '/approvals —— 查看当前会话待确认的写操作',
      async run({ msg }) {
        const list = approvals.listPending(msg.chatId);
        if (!list.length) {
          await sendText(msg.chatId, '当前没有待确认的写操作。');
          return;
        }
        const lines = [`待确认写操作（${list.length} 条）：`, ''];
        for (const a of list) {
          let input;
          try {
            input = a.input ?? JSON.parse(a.input_json ?? '{}');
          } catch {
            input = {};
          }
          lines.push(`· \`${a.id}\`\n${describeToolAction(a.tool, input ?? {})}`, '');
        }
        lines.push('', '批准：`/approve <id>` · 拒绝：`/reject <id>`');
        await sendText(msg.chatId, lines.join('\n'));
      },
    },
    {
      name: '/approve',
      aliases: ['批准'],
      bareArgs: approvalArgs,
      help: '/approve <id> —— 确认并执行一条被拦截的写操作',
      async run({ msg, args }) {
        const id = (args[0] || '').trim();
        if (!id) {
          await sendText(msg.chatId, '用法：`/approve <id>`（查看待审批：`/approvals`）');
          return;
        }
        const verdict = approvals.approve(id, { chatId: msg.chatId, openId: msg.openId });
        if (!verdict.ok) {
          await sendText(msg.chatId, `❌ ${approvalReason(id, verdict)}`);
          return;
        }
        const rec = verdict.record;
        let result;
        try {
          result = await runTool(rec.tool, rec.input, {
            chatId: msg.chatId,
            openId: msg.openId,
            mcp: getMcp(),
            sendText,
            workspace: config.workspace,
            bypassApproval: [rec.tool],
          });
        } catch (err) {
          result = { error: err?.message ?? String(err) };
        }
        const preview = typeof result === 'string' ? result : JSON.stringify(result ?? null, null, 2);
        const shellFailed = rec.tool === 'bash' && (result?.timed_out || result?.exit_code !== 0);
        if (toolFailed(result) || shellFailed) {
          await sendText(msg.chatId, `⚠️ 审批 #${rec.id} 已批准，但执行失败：${String(result?.error || result?.text || preview).slice(0, 1200)}`);
          return;
        }
        await sendText(
          msg.chatId,
          `✅ 已执行审批 #${rec.id}：${rec.summary}\n\n结果：\n${preview.slice(0, 1200)}`,
        );
      },
    },
    {
      name: '/reject',
      aliases: ['拒绝'],
      bareArgs: approvalArgs,
      help: '/reject <id> —— 取消一条待确认的写操作',
      async run({ msg, args }) {
        const id = (args[0] || '').trim();
        if (!id) {
          await sendText(msg.chatId, '用法：`/reject <id>`');
          return;
        }
        const verdict = approvals.reject(id, { chatId: msg.chatId, openId: msg.openId });
        if (verdict.ok) {
          await sendText(msg.chatId, `🚫 已取消写操作 #${verdict.record.id}：${verdict.record.summary}`);
        } else {
          await sendText(msg.chatId, `❌ ${approvalReason(id, verdict)}`);
        }
      },
    },
    {
      name: '/selfedit',
      aliases: ['/se'],
      help: '/selfedit <需求> —— 改我自己的源码并跑验证（confirm 才重启）',
      async run({ msg, args }) {
        const sub = (args[0] || '').toLowerCase();
        if (sub && sub !== 'status' && (msg.chatType !== 'p2p' || !(await isAdmin(msg)))) {
          await sendText(msg.chatId, '⛔ 自改管理命令仅允许 ADMIN_OPEN_IDS 中配置的管理员在私聊中使用。');
          return;
        }
        const enabledNow = store.getJson('selfedit:enabled', config.selfedit.enabled);

        if (sub === 'status') {
          const rows = store.listSelfedit(8);
          if (!rows.length) {
            await sendText(msg.chatId, '还没有自改记录。');
            return;
          }
          const lines = [`自改开关：${enabledNow ? '开' : '关'}`, ''];
          for (const r of rows) {
            lines.push(`#${r.id} ${String(r.status).padEnd(16)} ${String(r.request).slice(0, 34)}  ${r.diff_stat ?? ''}`);
          }
          await sendText(msg.chatId, lines.join('\n'));
          return;
        }

        if (sub === 'on' || sub === 'off') {
          store.setJson('selfedit:enabled', sub === 'on');
          await sendText(msg.chatId, `自改已${sub === 'on' ? '开启' : '关闭'}。`);
          return;
        }

        if (sub === 'confirm') {
          const explicit = Number(args[1]);
          const rec = Number.isInteger(explicit) && explicit > 0 ? store.getSelfedit(explicit) : store.latestSelfedit();
          if (!rec || rec.status !== 'awaiting_confirm') {
            await sendText(msg.chatId, `没有待生效的自改（最新状态：${rec?.status ?? '无'}）。`);
            return;
          }
          const res = confirmSelfEdit(rec.id);
          if (!res.ok) {
            await sendText(msg.chatId, `没法重启：${res.reason}`);
            return;
          }
          await sendText(msg.chatId, `正在重启生效（#${rec.id}）…\n服务会断几秒，起来后我会主动告诉你结果。`);
          return;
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
          return;
        }

        if (!enabledNow) {
          await sendText(msg.chatId, '自改功能当前关闭。发 `/selfedit on` 打开。');
          return;
        }

        const request = args.join(' ');
        await sendText(
          msg.chatId,
          `收到，开始自改：${request.slice(0, 60)}\n改代码 + 跑 verify，大概 1–3 分钟，好了我发结果给你。`,
        );

        startSelfEdit({
          request,
          ctx: { chatId: msg.chatId, openId: msg.openId, mcp: getMcp(), sendText, workspace: config.workspace },
        })
          .then(async (res) => {
            if (!res.ok) {
              const tail = (res.verifyTail ?? '').split('\n').slice(-12).join('\n');
              const quarantined = res.quarantined?.length
                ? `\n已保留 ${res.quarantined.length} 个额外文件于 state/selfedit/${res.id}-untracked/：${res.quarantined.slice(0, 6).join('、')}`
                : '';
              await sendText(msg.chatId, `❌ 自改 #${res.id ?? '?'} 没成：${res.reason}${quarantined}${tail ? `\n\n${tail}` : ''}`);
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
      },
    },
    {
      name: '/watch',
      aliases: ['盯'],
      bareArgs: (args) => args.length > 0,
      help: '/watch <目录名> —— 盯住某个会话，它跑完一轮就推消息给你',
      async run({ msg, args }) {
        const ref = args.join(' ').trim();
        if (!ref) {
          const ids = watchedSessions();
          if (!ids.length) {
            await sendText(msg.chatId, '目前没有盯任何会话。\n用法：`/watch herdr` 或 `/watch VQC0901`');
            return;
          }
          const live = new Map(listSessions().map((s) => [s.sessionId, s]));
          const lines = [`正在盯 ${ids.length} 个会话：`, ''];
          for (const id of ids) {
            const s = live.get(id);
            lines.push(s ? `· ${sessionLabel(s)}` : `· ${id.slice(0, 8)}（已不在运行）`);
          }
          lines.push('', '取消：`/unwatch <同上的目录名>`');
          await sendText(msg.chatId, lines.join('\n'));
          return;
        }
        const found = resolveSession(ref);
        if (found.error) {
          const cands = (found.sessions ?? []).map(sessionLabel);
          await sendText(msg.chatId, cands.length ? `${found.error}\n\n${cands.join('\n')}` : found.error);
          return;
        }
        addWatch(found.session);
        await sendText(
          msg.chatId,
          `已盯住：${sessionLabel(found.session)}\n它每跑完一轮我就给你推一条消息（含用时、工具调用数、最后的回复）。`,
        );
      },
    },
    {
      name: '/unwatch',
      aliases: ['别盯'],
      bareArgs: (args) => args.length > 0,
      help: '/unwatch <目录名> —— 取消监听',
      async run({ msg, args }) {
        const ref = args.join(' ').trim();
        if (!ref) {
          await sendText(msg.chatId, '用法：`/unwatch <会话目录名或 id 前缀>`');
          return;
        }
        const found = resolveSession(ref);
        if (found.error) {
          const cands = (found.sessions ?? []).map(sessionLabel);
          await sendText(msg.chatId, cands.length ? `${found.error}\n\n${cands.join('\n')}` : found.error);
          return;
        }
        removeWatch(found.session.sessionId);
        await sendText(msg.chatId, `已取消监听：${sessionLabel(found.session)}`);
      },
    },
    {
      name: '/report',
      aliases: ['日报'],
      exact: true,
      help: '/report —— 立刻生成一次 Jira 日报（不等定时）',
      async run({ msg }) {
        await sendText(msg.chatId, '正在生成 Jira 日报，稍等…');
        const { text: report, stats } = await buildDailyJiraReport({ mcp: getMcp(), sendText, chatId: msg.chatId });
        await sendText(msg.chatId, report);
        log.info('手动日报已发送', JSON.stringify(stats));
      },
    },
    {
      name: '/stats',
      aliases: ['统计'],
      help: '/stats [小时数] —— 查看最近 LLM 运行次数、耗时与 token 统计',
      async run({ msg, args }) {
        const hours = Math.max(1, Math.min(Number(args[0]) || 24, 24 * 30));
        const s = store.runStats(Date.now() - hours * 3_600_000);
        const cacheRead = s.cacheRead ?? 0;
        const cacheCreation = s.cacheCreation ?? 0;
        const inputTokens = s.tokensIn + cacheRead + cacheCreation;
        const hitRate = inputTokens ? `${(100 * cacheRead / inputTokens).toFixed(1)}%` : '-';
        const lines = [
          `【运行统计 · 最近 ${hours} 小时】`,
          `· 总请求：${s.total}（成功 ${s.ok} · 截断 ${s.truncated} · 失败 ${s.error}）`,
          `· Token：输入 ${s.tokensIn.toLocaleString()} · 输出 ${s.tokensOut.toLocaleString()}`,
          `· Prompt Cache：读取 ${cacheRead.toLocaleString()} · 创建 ${cacheCreation.toLocaleString()} · 命中率 ${hitRate}`,
          `· 平均耗时：${s.avgMs ? `${(s.avgMs / 1000).toFixed(1)}s` : '-'}`,
        ];
        await sendText(msg.chatId, lines.join('\n'));
      },
    },
    {
      name: '/health',
      aliases: ['状态'],
      help: '/health —— 查看服务健康状态（WS / MCP / 后台任务 / 内存）',
      async run({ msg }) {
        const mcpClients = getMcp() ?? {};
        const mcpLines = Object.values(mcpClients).map((c) => {
          const st = c.status?.() ?? { name: '?', connected: false, tools: 0 };
          return `  - ${st.name}: ${st.connected ? `✅ 已连接 (${st.tools} 工具)` : `⚠️ 未连接${st.lastError ? ` (${st.lastError.slice(0, 60)})` : ''}`}`;
        });
        const memMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
        const uptime = formatDuration(Date.now() - startedAt);
        const lines = [
          '【服务健康状态】',
          `· 运行时长：${uptime || '<1 秒'} · 内存：${memMb} MB`,
          `· 模型：${config.llm.model}（Prompt Cache: ${config.llm.promptCache ? '开' : '关'}）`,
          `· 飞书长连接：${getWsHealthy() ? '✅ connected' : '⚠️ degraded'} · 卡片模式：${config.feishuUi.cardsEnabled ? '开' : '关'}`,
          `· 写操作审批闸门：${config.agent.approvalGate ? '开' : '关'}`,
          `· 后台任务运行中：${tasks.running().length} · 待触发提醒：${onceTasks.pending(100, reminderScope(msg)).length}`,
          ...(!config.security.allowedOpenIds.length ? ['· ⚠️ ALLOWED_OPEN_IDS 未配置，私聊用户未受限'] : []),
          ...(!config.schedule.enabled ? ['· ⚠️ SCHEDULE_ENABLED=0，定时投递已禁用'] : []),
          '· MCP 服务：',
          ...(mcpLines.length ? mcpLines : ['  - （无）']),
        ];
        await sendText(msg.chatId, lines.join('\n'));
      },
    },
    {
      name: '/reset',
      aliases: ['重置', '清空上下文'],
      exact: true,
      help: '/reset —— 清空本会话上下文',
      async run({ msg }) {
        store.clearHistory(msg.chatId);
        await sendText(msg.chatId, '已清空本会话的对话上下文。');
      },
    },
    {
      name: '/whoami',
      aliases: ['/id'],
      exact: true,
      help: '/whoami —— 查看当前 open_id / chat_id',
      async run({ msg }) {
        await sendText(msg.chatId, `open_id: ${msg.openId}\nchat_id: ${msg.chatId}\nchat_type: ${msg.chatType}`);
      },
    },
    {
      name: '/help',
      aliases: ['/?', '帮助'],
      exact: true,
      help: '/help —— 显示帮助',
      async run({ msg }) {
        const lines = [
          '我支持这些用法：',
          '· 直接说需求，例如「查一下我未解决的 Jira 问题」「明天 16:00 提醒我开会」',
          ...catalog.filter((c) => c.name !== '/help').map((c) => `· ${c.help}`),
          '',
          `定时巡检：每天 ${config.schedule.jiraDailyTime} 自动推 Jira 日报`,
        ];
        await sendText(msg.chatId, lines.join('\n'));
      },
    },
  ];

  const byTrigger = new Map();
  for (const cmd of catalog) {
    byTrigger.set(cmd.name.toLowerCase(), cmd);
    for (const alias of cmd.aliases) byTrigger.set(alias.toLowerCase(), cmd);
  }

  return {
    catalog,
    async dispatch(msg, text) {
      const trimmed = String(text ?? '').trim();
      if (!trimmed) return false;
      const parts = trimmed.split(/\s+/);
      const head = (parts[0] || '').toLowerCase();
      const cmd = byTrigger.get(head);
      if (!cmd) return false;
      const args = parts.slice(1);
      if (args.length && (cmd.exact || (!head.startsWith('/') && !cmd.bareArgs?.(args)))) return false;
      await cmd.run({ msg, text: trimmed, args });
      return true;
    },
  };
}
