import { exec, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';
import { listSessions, resolveSession, summarizeSession, injectPrompt, sessionLabel } from './dsh.js';
import { addWatch } from './watcher.js';
import { store } from './store.js';
import { createTaskRegistry, shortenPath, formatDuration } from './tasks.js';

const MAX_OUT = config.agent.maxToolResultChars;

function clip(text, max = MAX_OUT) {
  const s = typeof text === 'string' ? text : JSON.stringify(text, null, 2);
  if (!s) return s;
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[输出被截断，原长 ${s.length} 字符]`;
}

/* ------------------------------------------------------------------ *
 * Shell safety: this agent runs on a personal workstation, so bash is
 * genuinely useful — but a handful of commands have no legitimate use
 * here and would be unrecoverable.
 * ------------------------------------------------------------------ */
const DENY = [
  /\brm\s+(-[a-zA-Z]*\s+)*-?[a-zA-Z]*[rf][a-zA-Z]*\s+\/(\s|$)/,
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+.*\bof=\/dev\/[sh]d/,
  /\bshutdown\b|\breboot\b|\bpoweroff\b/,
  /:\(\)\s*\{.*\};\s*:/,
];

function risky(command) {
  return DENY.some((re) => re.test(command));
}

const jira = (mcp) => ({
  async search({ jql, fields, limit }) {
    return mcp.atlassian.callTool('jira_search', {
      jql,
      limit: Math.min(Number(limit) || 20, 50),
      fields: fields || 'summary,status,priority,issuetype,project,updated,duedate,assignee,reporter,labels',
    });
  },
});

/* ------------------------------------------------------------------ *
 * Tool catalogue. `agent` prompt lists reference these names.
 * ------------------------------------------------------------------ */
export const TOOL_DEFS = {
  now: {
    name: 'now',
    description: '获取当前日期时间（本地时区）。做时间相关判断前先调用它，不要凭印象。',
    input_schema: { type: 'object', properties: {}, required: [] },
    async run() {
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return {
        iso: d.toISOString(),
        local: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
        weekday: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()],
      };
    },
  },

  send_message: {
    name: 'send_message',
    description:
      '给当前会话（或指定的 chat_id）发送一条飞书消息。适合把长任务拆成"先回一条进度、稍后补结果"，或在定时任务里主动推送。',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '消息正文，支持 markdown 子集' },
        chat_id: { type: 'string', description: '可选，目标会话 id；默认当前会话' },
      },
      required: ['text'],
    },
    async run(input, ctx) {
      const target = input.chat_id || ctx.chatId;
      if (!target) return { ok: false, error: '没有可用的会话 id' };
      const ids = await ctx.sendText(target, input.text);
      return { ok: true, message_ids: ids };
    },
  },

  delegate: {
    name: 'delegate',
    description:
      '把一项独立的子任务交给专职子 agent 执行，并拿到它的最终结论。子 agent 看不到当前对话上下文，任务描述必须自包含（带上 Jira 单号、文件路径、时间范围等）。',
    input_schema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['jira', 'code', 'reporter'],
          description: 'jira=Jira 查询与操作；code=本机命令与文件；reporter=把事实整理成报告',
        },
        task: { type: 'string', description: '自包含的任务描述' },
      },
      required: ['agent', 'task'],
    },
    async run(input, ctx) {
      if (typeof ctx.delegate !== 'function') return { error: '当前上下文不支持委派' };
      if (ctx.depth >= config.agent.maxDelegateDepth) return { error: '委派层级已达上限' };
      const text = await ctx.delegate(input.agent, input.task);
      return { agent: input.agent, result: clip(text) };
    },
  },

  bash: {
    name: 'bash',
    description:
      '在本机执行 shell 命令，返回退出码与输出。默认工作目录是 workspace。用于查文件、跑构建、看 git、执行脚本。不要用它做无意义的探测。',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        cwd: { type: 'string', description: '可选工作目录，默认 workspace' },
        timeout_ms: { type: 'integer', description: '超时毫秒，默认 120000' },
      },
      required: ['command'],
    },
    async run(input, ctx) {
      const command = String(input.command || '').trim();
      if (!command) return { error: 'command 不能为空' };
      if (risky(command)) {
        log.warn('拒绝高危命令:', command);
        return { error: '该命令被安全策略拒绝（可能造成不可恢复的破坏），请换一种做法或让用户手工执行' };
      }
      const cwd = input.cwd || ctx.workspace || config.workspace;
      const timeout = Math.min(Number(input.timeout_ms) || 120_000, 600_000);

      return await new Promise((resolve) => {
        exec(command, { cwd, timeout, maxBuffer: 8 * 1024 * 1024, shell: '/bin/bash' }, (err, stdout, stderr) => {
          resolve({
            exit_code: err?.code ?? 0,
            timed_out: Boolean(err?.killed),
            stdout: clip(stdout || ''),
            stderr: clip(stderr || ''),
          });
        });
      });
    },
  },

  read_file: {
    name: 'read_file',
    description: '读取文本文件内容（带行号）。大文件请用 offset/limit 分段读。',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '绝对路径，或相对 workspace 的路径' },
        offset: { type: 'integer', description: '起始行，从 1 开始' },
        limit: { type: 'integer', description: '最多读取行数，默认 400' },
      },
      required: ['path'],
    },
    async run(input, ctx) {
      const file = path.resolve(ctx.workspace || config.workspace, input.path);
      const text = await fs.readFile(file, 'utf8');
      const lines = text.split('\n');
      const offset = Math.max(Number(input.offset) || 1, 1);
      const limit = Math.min(Number(input.limit) || 400, 2000);
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const numbered = slice.map((l, i) => `${String(offset + i).padStart(5)}→${l}`).join('\n');
      return { path: file, total_lines: lines.length, content: clip(numbered) };
    },
  },

  write_file: {
    name: 'write_file',
    description: '写入（覆盖）文本文件。目录不存在会自动创建。',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '绝对路径，或相对 workspace 的路径' },
        content: { type: 'string', description: '文件完整内容' },
      },
      required: ['path', 'content'],
    },
    async run(input, ctx) {
      const file = path.resolve(ctx.workspace || config.workspace, input.path);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, String(input.content ?? ''), 'utf8');
      const st = await fs.stat(file);
      return { ok: true, path: file, bytes: st.size };
    },
  },

  list_dir: {
    name: 'list_dir',
    description: '列出目录内容（区分文件/目录）。',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: '目录路径，默认 workspace' } },
      required: [],
    },
    async run(input, ctx) {
      const dir = path.resolve(ctx.workspace || config.workspace, input.path || '.');
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return {
        path: dir,
        entries: entries
          .slice(0, 300)
          .map((e) => `${e.isDirectory() ? 'd' : '-'} ${e.name}`),
      };
    },
  },

  /* ---- 本机正在运行的 dsh agent 会话（远程查看 / 下指令） ---- */
  list_agents: {
    name: 'list_agents',
    description:
      '列出本机当前正在运行的 dsh agent 会话（含工作目录、运行时长、pid）。用户问"哪些 agent 在跑""几个任务"时用它。',
    input_schema: { type: 'object', properties: {}, required: [] },
    async run() {
      const sessions = listSessions();
      if (!sessions.length) return { sessions: [], note: '当前没有正在运行的 dsh 会话' };
      return {
        count: sessions.length,
        sessions: sessions.map((s) => ({
          id: s.sessionId.slice(0, 8),
          fullId: s.sessionId,
          cwd: s.cwd,
          pid: s.pid,
          ageMin: s.ageMin,
          label: sessionLabel(s),
        })),
      };
    },
  },

  agent_status: {
    name: 'agent_status',
    description:
      '查看某个正在运行的 dsh agent 会话当前在干什么：最后一次用户指令、最后一次助手回复、最近调用的工具、是否有后台任务在跑。session 可传 id 前缀或工作目录片段。',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '会话 id 前缀，或工作目录里的片段（如 herdr、cameraservice）' },
      },
      required: ['session'],
    },
    async run(input) {
      const found = resolveSession(input.session);
      if (found.error) return { error: found.error, candidates: (found.sessions ?? []).map(sessionLabel) };
      const s = found.session;
      const sum = summarizeSession(s.sessionId);
      if (sum.error) return { error: sum.error, session: { id: s.sessionId.slice(0, 8), cwd: s.cwd } };
      const clipText = (t, n = 700) => (t && t.length > n ? `${t.slice(0, n)}…` : t || '');
      return {
        session: { id: s.sessionId.slice(0, 8), fullId: s.sessionId, cwd: s.cwd, pid: s.pid, ageMin: s.ageMin },
        lastActivity: sum.lastEventLabel,
        lastUser: clipText(sum.lastUserText),
        lastAssistant: clipText(sum.lastAssistantText),
        runningJob: sum.runningJob,
        recentTools: sum.recentTools.map((t) => `${t.name} ${t.args}`.trim()),
        scannedEvents: sum.eventCount,
      };
    },
  },

  agent_send: {
    name: 'agent_send',
    description:
      '给某个正在运行的 dsh agent 会话发送新的指示（写入它的输入框并回车提交）。属于写操作：执行前必须先把"要发给哪个会话、发什么"告诉用户并得到确认。',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '会话 id 前缀，或工作目录片段' },
        instruction: { type: 'string', description: '要发送的指示正文' },
        submit: { type: 'boolean', description: '是否立刻回车提交，默认 true' },
      },
      required: ['session', 'instruction'],
    },
    async run(input) {
      const found = resolveSession(input.session);
      if (found.error) return { error: found.error, candidates: (found.sessions ?? []).map(sessionLabel) };
      const s = found.session;
      const res = await injectPrompt(s.sessionId, input.instruction, { submit: input.submit !== false });
      log.info(`注入指示 → ${s.sessionId.slice(0, 8)} (${s.cwd}): ${input.instruction.slice(0, 120)}`);
      // Auto-watch: if we just handed it work, report back the moment it lands.
      let watching = false;
      if (res.ok) {
        try {
          addWatch(s);
          watching = true;
        } catch (err) {
          log.warn('自动监听会话失败:', err?.message ?? err);
        }
      }
      return { ...res, watching, session: { id: s.sessionId.slice(0, 8), cwd: s.cwd } };
    },
  },

  /* ---- 在 herdr 里开新 agent 跑独立任务 ---- */
  spawn_agent: {
    name: 'spawn_agent',
    description:
      '在 herdr 里新开一个 agent（独立 tab 或分屏），让它单独跑一项任务，不占用当前会话。任务必须自包含——新 agent 看不到你和用户的对话。派出去后立刻就能回答用户，跑完会有通知。',
    input_schema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '自包含的任务描述' },
        cwd: { type: 'string', description: '工作目录；默认用 AGENT_WORKSPACE，不要留空' },
        name: { type: 'string', description: 'agent 名字（小写字母开头，可含数字/-/_），默认 spawn-时分秒' },
        artifact: { type: 'string', description: '可选：约定产物文件的绝对路径（如报告 md），完成通知里会带上' },
        split: { type: 'boolean', description: 'true=在当前 pane 分屏；默认新开一个 tab' },
      },
      required: ['task'],
    },
    async run(input, ctx) {
      const script = path.join(config.root, 'scripts', 'spawn-agent.mjs');
      // Never let herdr pick the directory: an empty cwd lands the agent in
      // whatever pane happened to be focused when the bot ran.
      const cwd = input.cwd ? String(input.cwd) : config.workspace;
      // --json is unconditional: without it the script prints human text and
      // the caller loses the pane id it needs to follow up.
      const args = [script, String(input.task), '--json', '--cwd', cwd];
      if (input.name) args.push('--name', input.name);
      if (input.split) args.push('--split');

      const home = process.env.HOME ?? '';
      const env = { ...process.env, PATH: `${home}/.local/bin:${process.env.PATH ?? ''}` };
      const res = spawnSync(process.execPath, args, { encoding: 'utf8', env, timeout: 300_000 });

      const stdout = (res.stdout ?? '').trim();
      if (res.error) return { ok: false, error: `启动失败：${res.error.message}` };
      if (res.status !== 0) {
        return { ok: false, error: (res.stderr || stdout || `exit ${res.status}`).slice(-600) };
      }

      let parsed;
      try {
        parsed = JSON.parse(stdout.split('\n').filter(Boolean).at(-1));
      } catch {
        return { ok: true, raw: stdout.slice(-600), warning: '没能解析启动结果，未登记任务，因此不会有完成通知' };
      }
      if (!parsed?.ok) return parsed ?? { ok: false, error: '启动脚本没有返回 ok' };

      const task = tasks.create({
        name: parsed.name,
        paneId: parsed.paneId,
        tabId: parsed.tabId ?? null,
        cwd: parsed.cwd || cwd,
        task: String(input.task),
        artifact: input.artifact ? String(input.artifact) : null,
        chatId: ctx.chatId ?? null,
      });
      log.info(`spawn_agent → ${parsed.paneId} (${parsed.cwd || cwd}) 任务 #${task.id}`);
      return { ...parsed, cwd: parsed.cwd || cwd, taskId: task.id, watching: true };
    },
  },

  /* ---- 后台任务：派出去以后靠这里看进度，不要靠猜 ---- */
  task_list: {
    name: 'task_list',
    description:
      '列出从聊天里派出去的后台任务（id、名字、状态、pane、目录、跑了多久）。用户问"那个任务怎么样了""还有几个在跑"时用它。',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多几条，默认 10' },
        only_running: { type: 'boolean', description: '只看还在跑的' },
      },
      required: [],
    },
    async run(input) {
      const rows = input.only_running ? tasks.running() : tasks.recent(Number(input.limit) || 10);
      if (!rows.length) return { tasks: [], note: '还没有登记过任何后台任务' };
      return {
        count: rows.length,
        tasks: rows.map((t) => ({
          id: t.id,
          name: t.name,
          status: t.status,
          pane: t.pane_id,
          cwd: shortenPath(t.cwd),
          age: formatDuration(Date.now() - Number(t.created_at)),
          resultHead: (t.result ?? '').slice(0, 160),
        })),
      };
    },
  },

  task_status: {
    name: 'task_status',
    description: '查看单个后台任务的详情（原任务、进度、已完成时的结论）。只在需要细节时用，列表优先用 task_list。',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'integer', description: '任务编号（task_list 里的 id）' } },
      required: ['id'],
    },
    async run(input) {
      const t = tasks.get(input.id);
      if (!t) return { error: `没有任务 #${input.id}` };
      return {
        id: t.id,
        name: t.name,
        status: t.status,
        pane: t.pane_id,
        tab: t.tab_id,
        cwd: shortenPath(t.cwd),
        artifact: t.artifact,
        age: formatDuration(Date.now() - Number(t.created_at)),
        task: String(t.task ?? '').slice(0, 600),
        result: t.result ? String(t.result).slice(0, 1200) : null,
      };
    },
  },

  /* ---- Jira (bridged to mcp-atlassian) ---- */
  jira_search: {
    name: 'jira_search',
    description:
      '按 JQL 搜索 Jira 问题。JQL 示例：assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC',
    input_schema: {
      type: 'object',
      properties: {
        jql: { type: 'string' },
        limit: { type: 'integer', description: '最多返回条数，1-50，默认 20' },
        fields: { type: 'string', description: '逗号分隔的字段列表' },
      },
      required: ['jql'],
    },
    async run(input, ctx) {
      return jira(ctx.mcp).search(input);
    },
  },

  jira_get_issue: {
    name: 'jira_get_issue',
    description: '读取单个 Jira 问题的详情（描述、状态、评论等）。',
    input_schema: {
      type: 'object',
      properties: {
        issue_key: { type: 'string', description: "如 'C2600051-2559'" },
        comment_limit: { type: 'integer', description: '带多少条评论，默认 10' },
      },
      required: ['issue_key'],
    },
    async run(input, ctx) {
      return ctx.mcp.atlassian.callTool('jira_get_issue', {
        issue_key: input.issue_key,
        comment_limit: Number(input.comment_limit) || 10,
      });
    },
  },

  jira_add_comment: {
    name: 'jira_add_comment',
    description: '给 Jira 问题加评论（markdown）。属于写操作，执行前必须已获得用户同意。',
    input_schema: {
      type: 'object',
      properties: {
        issue_key: { type: 'string' },
        body: { type: 'string', description: '评论正文（markdown）' },
      },
      required: ['issue_key', 'body'],
    },
    async run(input, ctx) {
      return ctx.mcp.atlassian.callTool('jira_add_comment', {
        issue_key: input.issue_key,
        body: input.body,
      });
    },
  },

  jira_get_transitions: {
    name: 'jira_get_transitions',
    description: '查询某 Jira 问题当前可用的状态流转（用于知道能改成什么状态）。',
    input_schema: {
      type: 'object',
      properties: { issue_key: { type: 'string' } },
      required: ['issue_key'],
    },
    async run(input, ctx) {
      return ctx.mcp.atlassian.callTool('jira_get_transitions', { issue_key: input.issue_key });
    },
  },

  jira_transition_issue: {
    name: 'jira_transition_issue',
    description: '执行 Jira 状态流转（写操作，执行前必须已获得用户同意）。',
    input_schema: {
      type: 'object',
      properties: {
        issue_key: { type: 'string' },
        transition_id: { type: 'string', description: '流转名或 id，如 "In Progress"' },
        comment: { type: 'string', description: '可选，流转时附带评论' },
      },
      required: ['issue_key', 'transition_id'],
    },
    async run(input, ctx) {
      return ctx.mcp.atlassian.callTool('jira_transition_issue', {
        issue_key: input.issue_key,
        transition_id: input.transition_id,
        ...(input.comment ? { comment: input.comment } : {}),
      });
    },
  },

  jira_update_issue: {
    name: 'jira_update_issue',
    description: '更新 Jira 问题字段（写操作，执行前必须已获得用户同意）。',
    input_schema: {
      type: 'object',
      properties: {
        issue_key: { type: 'string' },
        fields: { type: 'string', description: 'JSON 字符串，如 {"priority":{"name":"High"}}' },
      },
      required: ['issue_key', 'fields'],
    },
    async run(input, ctx) {
      return ctx.mcp.atlassian.callTool('jira_update_issue', {
        issue_key: input.issue_key,
        fields: input.fields,
      });
    },
  },

  jira_get_issue_dates: {
    name: 'jira_get_issue_dates',
    description: '查询 Jira 问题的时间信息与状态流转历史（判断"卡了多久"很有用）。',
    input_schema: {
      type: 'object',
      properties: {
        issue_key: { type: 'string' },
        include_status_changes: { type: 'boolean' },
      },
      required: ['issue_key'],
    },
    async run(input, ctx) {
      return ctx.mcp.atlassian.callTool('jira_get_issue_dates', {
        issue_key: input.issue_key,
        include_status_changes: input.include_status_changes ?? true,
      });
    },
  },
};

/** Shared task registry — one per process, over the live database. */
export const tasks = createTaskRegistry(store);

/** Anthropic-format tool definitions for the named subset. */
export function toolDefsFor(names) {
  return names.map((n) => {
    const def = TOOL_DEFS[n];
    if (!def) throw new Error(`未知工具: ${n}`);
    return { name: def.name, description: def.description, input_schema: def.input_schema };
  });
}

/** Execute a tool, always returning a JSON-serialisable value. */
export async function runTool(name, input, ctx) {
  const def = TOOL_DEFS[name];
  if (!def) return { error: `未知工具: ${name}` };
  try {
    const out = await def.run(input ?? {}, ctx);
    return out ?? { ok: true };
  } catch (err) {
    log.warn(`工具 ${name} 失败: ${err?.message ?? err}`);
    return { error: String(err?.message ?? err).slice(0, 800) };
  }
}
