import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, readlinkSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { resolveModel } from './model-selection.js';
import { log } from './log.js';
import {
  listAllSessions,
  resolveSession,
  summarizeSession,
  sessionLabel,
} from './sessions.js';
import { store } from './store.js';
import { createTaskRegistry, shortenPath, formatDuration } from './tasks.js';
import { createOnceTaskRegistry, formatLocalDateTime } from './once-tasks.js';
import { approvals as defaultApprovals, formatApprovalNotice } from './approvals.js';
import { runGrouped } from './proc.js';

const MAX_OUT = config.agent.maxToolResultChars;

function clip(text, max = MAX_OUT) {
  const s = typeof text === 'string' ? text : JSON.stringify(text, null, 2);
  if (!s) return s;
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[输出被截断，原长 ${s.length} 字符]`;
}

function execFileAsync(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        error: err && typeof err.code !== 'number' ? err : null,
        status: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        timedOut: Boolean(err?.killed),
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      });
    });
  });
}

/* ------------------------------------------------------------------ *
 * Shell & file safety: this agent runs on a personal workstation, so
 * bash and file I/O are genuinely useful — but destructive commands
 * and credential files must be blocked at the code boundary.
 * ------------------------------------------------------------------ */
const DENY = [
  /\brm\s+(-[a-zA-Z]*\s+)*-?[a-zA-Z]*[rf][a-zA-Z]*\s+\/(\*|\s|$)/,
  /\bmkfs(\.\w+)?\b/,
  /\bdd\s+.*\bof=\/dev\/[sh]d/,
  /\bshutdown\b|\breboot\b|\bpoweroff\b/,
  /:\(\)\s*\{.*\};\s*:/,
];

function risky(command) {
  return DENY.some((re) => re.test(command));
}

const READ_COMMANDS = new Set('ls pwd cat head tail wc grep rg find stat file du df which echo date whoami uname ps tree jq sort uniq cut diff git'.split(' '));
const READ_GIT_COMMANDS = new Set('status log diff show rev-parse ls-files blame describe'.split(' '));
const SHELL_WORD = /(?:'[^']*'|"[^"\\]*"|[^\s'"\\;&|<>(){}*?[\]~#])+/y;
const SHELL_SEPARATOR = /(?:&&|\|\||;|\|)/y;
const SENSITIVE_COMMAND_PATH = /(?:\.ssh|\.env|\.credentials|\.aws\/credentials)/i;

/** Conservative classifier: commands outside this simple read-only grammar need approval. */
export function isReadOnlyCommand(command, cwd = config.workspace) {
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return false;
  const source = command.replace(/(?<![^ \t])(?:2>&1|2>\/dev\/null)(?=$|[ \t;&|])/g, '')
    .replace(/^[ \t]+|[ \t]+$/g, '');
  if (!source || /[><`$]/.test(source) || isSensitivePath(cwd)) return false;

  const safeSegment = ([name, ...args]) => {
    if (!READ_COMMANDS.has(name)) return false;
    if (args.some((arg) => SENSITIVE_COMMAND_PATH.test(arg))) return false;
    if (name === 'find' && args.some((arg) => /^-(?:exec(?:dir)?|delete|ok(?:dir)?|fprint(?:0|f)?|fls)$/i.test(arg))) return false;
    if (name === 'git' && (!READ_GIT_COMMANDS.has(args[0]) || args.slice(1).some((arg) => {
      const option = arg.split('=', 1)[0];
      return option.startsWith('--') && option.length > 2 &&
        ['--output', '--ext-diff', '--textconv', '--exec'].some((flag) => flag.startsWith(option));
    }))) return false;
    // These otherwise read-only programs accept options or arguments that write files.
    if (name === 'sort' && args.some((arg) => /^-[^-]*o|^--(?:o|comp|tem)/.test(arg))) return false;
    if (name === 'tree' && args.some((arg) => /^-[^-]*o/.test(arg))) return false;
    if (name === 'uniq') {
      const endOfOptions = args.indexOf('--');
      if (args.filter((arg, i) => !arg.startsWith('-') || (endOfOptions >= 0 && i > endOfOptions)).length > 1) return false;
    }
    if (name === 'date' && args.some((arg) => !arg.startsWith('+') && !['-u', '--utc', '--universal'].includes(arg))) return false;
    // Check ordinary path operands (including paths in --option=value) for
    // aliases of credential locations as well as their spelling above.
    return !args.some((arg) => {
      const operand = arg.startsWith('--') ? arg.split(/=(.*)/s)[1] : arg;
      return operand && isSensitivePath(path.resolve(cwd, operand));
    });
  };

  let words = [];
  for (let i = 0; i < source.length;) {
    if (/[ \t]/.test(source[i])) {
      i++;
      continue;
    }
    SHELL_SEPARATOR.lastIndex = i;
    const separator = SHELL_SEPARATOR.exec(source);
    if (separator) {
      if (!safeSegment(words)) return false;
      words = [];
      i = SHELL_SEPARATOR.lastIndex;
      continue;
    }
    SHELL_WORD.lastIndex = i;
    const word = SHELL_WORD.exec(source);
    if (!word) return false;
    words.push(word[0].replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double));
    i = SHELL_WORD.lastIndex;
  }
  return safeSegment(words);
}

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.credentials.yaml',
  '.credentials.json',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'authorized_keys',
]);

/** True if a resolved path points at secrets or credential stores. */
export function isSensitivePath(filePath) {
  const lexical = path.resolve(String(filePath || ''));
  const blocked = (file) => {
    const resolved = file.replace(/\\/g, '/').toLowerCase();
    return resolved.split('/').some((part) =>
      SENSITIVE_BASENAMES.has(part) || part === '.ssh' || /^\.credentials(?:\.|$)/.test(part) ||
      (part !== '.env.example' && /\.env(?:\.[^/]+)?$/.test(part)),
    ) || /(?:^|\/)\.aws\/credentials(?:\/|$)/.test(resolved);
  };
  if (blocked(lexical)) return true;
  try {
    return blocked(resolveThroughExistingParent(lexical));
  } catch (err) {
    // A realpath I/O or symlink loop error means we cannot validate the target.
    return err.code !== 'ENOTDIR';
  }
}

function resolveThroughExistingParent(file, seen = new Set()) {
  try {
    return realpathSync.native(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (seen.has(file)) throw new Error('symlink loop');
    seen.add(file);

    // realpath also returns ENOENT for a dangling symlink. Follow it explicitly
    // so a write cannot create a sensitive destination through that alias.
    let target;
    try {
      target = readlinkSync(file);
    } catch (linkErr) {
      if (!['ENOENT', 'EINVAL'].includes(linkErr.code)) throw linkErr;
    }
    const parent = path.dirname(file);
    if (target !== undefined) return resolveThroughExistingParent(path.resolve(parent, target), seen);
    if (parent === file) throw err;
    return path.join(resolveThroughExistingParent(parent, seen), path.basename(file));
  }
}

async function fileBaseline(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, bytes: 0, sha256: null };
    throw err;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`不是普通文件：${file}`);
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return { exists: true, bytes, sha256: hash.digest('hex') };
  } finally {
    await handle.close();
  }
}

function reminderScope(ctx) {
  return { chatId: ctx.chatId, includeNull: Boolean(ctx.chatId && ctx.chatId === config.adminChatId) };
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

/** Shared task & reminder registries — backed by the lazy live store. */
export const tasks = createTaskRegistry(store);
export const onceTasks = createOnceTaskRegistry(store, { graceMs: config.schedule.onceGraceMs });

/* ------------------------------------------------------------------ *
 * Tool catalogue. `agent` prompt lists reference these names.
 * Tools or inputs marked `mutating` are intercepted by the approval gate
 * unless `ctx.bypassApproval` is explicitly set.
 * ------------------------------------------------------------------ */
export const TOOL_DEFS = {
  now: {
    name: 'now',
    parallelSafe: true,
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
    mutating: (input, ctx) => Boolean(input?.chat_id && input.chat_id !== ctx?.chatId),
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
    parallelSafe: (input) => input?.agent !== 'code',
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
    mutating: (input, ctx) => !isReadOnlyCommand(input?.command, input?.cwd || ctx?.workspace || config.workspace),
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
    prepareApproval(input, ctx) {
      return { input: { ...input, cwd: path.resolve(input.cwd || ctx.workspace || config.workspace) } };
    },
    async run(input, ctx) {
      const command = String(input.command || '').trim();
      if (!command) return { error: 'command 不能为空' };
      if (risky(command)) {
        log.warn('拒绝高危命令:', command);
        return { error: '该命令被安全策略拒绝（可能造成不可恢复的破坏），请换一种做法或让用户手工执行' };
      }
      const cwd = input.cwd || ctx.workspace || config.workspace;
      const timeout = Math.max(1, Math.min(Number(input.timeout_ms) || 120_000, 600_000));
      const res = await runGrouped('/bin/bash', ['-c', command], { cwd, timeoutMs: timeout });
      return {
        exit_code: res.code ?? (res.timedOut ? 124 : 1),
        timed_out: res.timedOut,
        stdout: clip(res.stdout),
        stderr: clip(res.stderr),
      };
    },
  },

  read_file: {
    name: 'read_file',
    parallelSafe: true,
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
      if (isSensitivePath(file)) {
        log.warn('拒绝读取敏感文件:', file);
        return { error: `安全策略拒绝读取敏感凭证文件：${file}` };
      }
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
    mutating: true,
    description: '写入（覆盖）文本文件。目录不存在会自动创建。',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '绝对路径，或相对 workspace 的路径' },
        content: { type: 'string', description: '文件完整内容' },
      },
      required: ['path', 'content'],
    },
    async prepareApproval(input, ctx) {
      const file = path.resolve(ctx.workspace || config.workspace, input.path);
      if (isSensitivePath(file)) return { error: `安全策略拒绝写入敏感凭证文件：${file}` };
      return { input: { path: file, content: input.content, _baseline: await fileBaseline(file) } };
    },
    async run(input, ctx) {
      const file = path.resolve(ctx.workspace || config.workspace, input.path);
      if (isSensitivePath(file)) {
        log.warn('拒绝写入敏感文件:', file);
        return { ok: false, error: `安全策略拒绝写入敏感凭证文件：${file}` };
      }
      if (input._baseline) {
        const current = await fileBaseline(file).catch(() => null);
        if (!current || current.exists !== input._baseline.exists || current.sha256 !== input._baseline.sha256) {
          return { ok: false, error: '文件在发起审批后已变化，请重新发起' };
        }
      }
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, String(input.content ?? ''), 'utf8');
      const st = await fs.stat(file);
      return { ok: true, path: file, bytes: st.size };
    },
  },

  list_dir: {
    name: 'list_dir',
    parallelSafe: true,
    description: '列出目录内容（区分文件/目录）。',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: '目录路径，默认 workspace' } },
      required: [],
    },
    async run(input, ctx) {
      const dir = path.resolve(ctx.workspace || config.workspace, input.path || '.');
      if (isSensitivePath(dir)) return { error: `安全策略拒绝列出敏感目录：${dir}` };
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return {
        path: dir,
        entries: entries
          .slice(0, 300)
          .map((e) => `${e.isDirectory() ? 'd' : '-'} ${e.name}`),
      };
    },
  },

  /* ---- 一次性定时提醒（聊天里直接创建/查看/取消） ---- */
  schedule_reminder: {
    name: 'schedule_reminder',
    description:
      '登记一个一次性定时提醒，到指定本地时间（YYYY-MM-DD HH:MM）自动推送消息到当前飞书会话。调用前如果不确定今天日期请先调 now。',
    input_schema: {
      type: 'object',
      properties: {
        at: { type: 'string', description: '触发时间，24小时制本地时间，格式 YYYY-MM-DD HH:MM' },
        text: { type: 'string', description: '到点发送的提醒内容' },
      },
      required: ['at', 'text'],
    },
    async run(input, ctx) {
      const registry = ctx.onceTasks ?? onceTasks;
      const row = registry.add({
        at: input.at,
        text: input.text,
        chatId: ctx.chatId ?? null,
      });
      return {
        ok: true,
        id: row.id,
        dueAt: formatLocalDateTime(row.due_at),
        text: row.text,
        chatId: row.chat_id,
        ...(!config.schedule.enabled ? { warning: '当前 SCHEDULE_ENABLED=0，提醒已落库但定时投递已禁用' } : {}),
      };
    },
  },

  list_reminders: {
    name: 'list_reminders',
    parallelSafe: true,
    description: '列出当前待触发（或全部）的一次性定时提醒。',
    input_schema: {
      type: 'object',
      properties: {
        all: { type: 'boolean', description: 'true=包含已发送/已取消/已错过；默认只看待触发' },
      },
      required: [],
    },
    async run(input, ctx) {
      const registry = ctx.onceTasks ?? onceTasks;
      const scope = reminderScope(ctx);
      const rows = input.all ? registry.all(50, scope) : registry.pending(50, scope);
      return {
        count: rows.length,
        reminders: rows.map((r) => ({
          id: r.id,
          dueAt: formatLocalDateTime(r.due_at),
          status: r.status,
          text: r.text,
        })),
      };
    },
  },

  cancel_reminder: {
    name: 'cancel_reminder',
    description: '按 id 取消一个待触发的一次性提醒。',
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '提醒 id（list_reminders 返回的 8 位 id）' },
      },
      required: ['id'],
    },
    async run(input, ctx) {
      const registry = ctx.onceTasks ?? onceTasks;
      const res = registry.cancel(input.id, reminderScope(ctx));
      if (!res.ok) return { ok: false, reason: res.reason };
      return { ok: true, id: res.task.id, dueAt: formatLocalDateTime(res.task.due_at) };
    },
  },

  /* ---- 本机正在运行的 agent 会话（grok / dsh / claude / codex：远程查看 / 下指令） ---- */
  list_agents: {
    name: 'list_agents',
    parallelSafe: true,
    description:
      '列出本机当前正在运行的所有本地 agent 会话（grok / dsh / claude / codex，含工作目录、运行时长、pid）。用户问"哪些 agent 在跑""几个任务"时用它。',
    input_schema: { type: 'object', properties: {}, required: [] },
    async run(_input, ctx) {
      const sessions = ctx.control ? (await ctx.control.snapshot()).sessions : listAllSessions();
      if (!sessions.length) return { sessions: [], note: '当前没有正在运行的本地 agent 会话' };
      return {
        count: sessions.length,
        sessions: sessions.map((s) => ({
          id: s.sessionId.slice(0, 8),
          fullId: s.sessionId,
          kind: s.kind,
          paneId: s.paneId, status: s.status, name: s.name, taskId: s.taskId,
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
    parallelSafe: true,
    description:
      '查看某个正在运行的本地 agent 会话（grok / dsh / claude / codex）当前在干什么：最后一次用户指令、最后一次助手回复、最近调用的工具。session 可传 id 前缀、工作目录片段或 pid。',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '会话 id 前缀、工作目录片段或 pid' },
      },
      required: ['session'],
    },
    async run(input, ctx) {
      const found = ctx.control ? await ctx.control.resolve(input.session, ctx) : resolveSession(input.session);
      if (found.error) return { error: found.error, candidates: (found.sessions ?? []).map(sessionLabel) };
      const s = found.session;
      const sum = summarizeSession(s);
      if (sum.error) return { error: sum.error, session: { id: s.sessionId.slice(0, 8), kind: s.kind, cwd: s.cwd } };
      const clipText = (t, n = 700) => (t && t.length > n ? `${t.slice(0, n)}…` : t || '');
      return {
        session: { id: s.sessionId.slice(0, 8), fullId: s.sessionId, kind: s.kind, cwd: s.cwd, pid: s.pid, ageMin: s.ageMin },
        lastActivity: sum.lastEventLabel,
        lastUser: clipText(sum.lastUserText),
        lastAssistant: clipText(sum.lastAssistantText),
        runningJob: sum.runningJob,
        recentTools: (sum.recentTools ?? []).map((t) => `${t.name} ${t.args}`.trim()),
        scannedEvents: sum.eventCount,
      };
    },
  },

  agent_send: {
    name: 'agent_send',
    mutating: true,
    description:
      '给某个正在运行的本地 agent 会话（grok / dsh / claude / codex）发送新的指示。属于写操作：系统会生成待确认单，需用户 /approve 后才会实际发送。',
    input_schema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: '会话 id 前缀、工作目录片段或 pid' },
        instruction: { type: 'string', description: '要发送的指示正文' },
        submit: { type: 'boolean', description: '是否立刻回车提交（仅 dsh），默认 true' },
      },
      required: ['session', 'instruction'],
    },
    async prepareApproval(input, ctx) {
      const found = ctx.control ? await ctx.control.resolve(input.session, ctx) : resolveSession(input.session);
      if (found.error) return { error: found.error };
      const s = found.session;
      return {
        input: {
          session: s.sessionId,
          instruction: input.instruction,
          submit: input.submit,
          _target: { cwd: s.cwd, kind: s.kind, label: sessionLabel(s), pid: s.pid, terminalId: s.terminalId },
        },
      };
    },
    async run(input, ctx) {
      if (ctx.control) {
        const found = await ctx.control.resolve(input.session, ctx);
        const s = found.session;
        if (found.error || s?.offline || (input._target && (s.sessionId !== input.session ||
            s.kind !== input._target.kind || s.pid !== input._target.pid || s.terminalId !== input._target.terminalId))) {
          return { ok: false, error: found.error || '审批中的目标窗口已结束或改变，请重新发起' };
        }
        const res = await ctx.control.send(s, input.instruction, ctx, { submit: input.submit !== false });
        return { ...res, watching: !!res.ok && input.submit !== false,
          session: { fullId: s.sessionId, kind: s.kind, cwd: s.cwd } };
      }
      if (input._target && !listAllSessions().some(s => s.sessionId === input.session)) {
        return { ok: false, error: '审批中的目标会话已经结束，请重新发起' };
      }
      return { ok: false, error: '会话管理器未启动，未发送' };
    },
  },

  /* ---- 在 herdr 里开新 agent 跑独立任务（非阻塞异步） ---- */
  spawn_agent: {
    name: 'spawn_agent',
    mutating: true,
    description:
      '在 herdr 或本机 macOS 终端窗口启动独立 agent。任务必须自包含。两种模式都会跟踪任务轮次，完成后自动推送结论；终端窗口保留供继续交互。',
    input_schema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '自包含的任务描述' },
        agent: { type: 'string', enum: ['grok', 'claude', 'codex', 'dsh'] },
        model: { type: 'string', description: '交互 CLI 模型名或简称。按可用列表解析，多个候选时请用户确认，不要自行改选。' },
        mode: { type: 'string', enum: ['auto', 'herdr', 'terminal'] },
        cwd: { type: 'string', description: '工作目录；默认用 AGENT_WORKSPACE，不要留空' },
        name: { type: 'string', description: 'agent 名字（小写字母开头，可含数字/-/_），默认 spawn-时分秒' },
        artifact: { type: 'string', description: '可选：约定产物文件的绝对路径（如报告 md），完成通知里会带上' },
        split: { type: 'boolean', description: 'true=在当前 pane 分屏；默认新开一个 tab' },
      },
      required: ['task'],
    },
    async run(input, ctx) {
      if (ctx.control && !ctx.control.authorized(ctx)) return { ok: false, error: '未授权的会话' };
      const script = path.join(config.root, 'scripts', 'spawn-agent.mjs');
      // Never let herdr pick the directory: an empty cwd lands the agent in
      // whatever pane happened to be focused when the bot ran.
      const cwd = input.cwd ? String(input.cwd) : config.workspace;
      // --json is unconditional: without it the script prints human text and
      // the caller loses the pane id it needs to follow up.
      const agent = input.agent || config.spawn.agent;
      if (!['grok', 'claude', 'codex', 'dsh'].includes(agent)) return { ok: false, error: `不支持的交互 agent：${agent}` };
      const args = [script, '--json', '--cwd', cwd, '--mode', input.mode || config.spawn.mode, '--agent', agent];
      const bin = config.cliAgents[agent]?.bin;
      if (bin) args.push('--bin', bin);
      if (input.model) args.push('--model', input.model);
      if (config.spawn.terminalApp) args.push('--terminal-app', config.spawn.terminalApp);
      if (config.spawn.cmd) args.push('--cmd', config.spawn.cmd);
      if (input.name) args.push('--name', input.name);
      if (input.split) args.push('--split');
      args.push('--', String(input.task));

      const home = process.env.HOME ?? os.homedir();
      const env = { ...process.env, PATH: `${home}/.local/bin:${process.env.PATH ?? ''}` };
      const res = await (ctx.execSpawnScript ?? execFileAsync)(process.execPath, args, { env, timeout: 300_000 });

      const stdout = res.stdout.trim();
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

      const registry = ctx.tasks ?? tasks;
      let task;
      try {
        task = registry.create({
          name: parsed.name, paneId: parsed.paneId, tabId: parsed.tabId ?? null, cwd: parsed.cwd || cwd,
          task: String(input.task), artifact: input.artifact ? String(input.artifact) : null, chatId: ctx.chatId ?? null,
        });
      } catch (e) {
        log.error(`已启动 ${parsed.paneId}，但无法登记后台任务：${e.message}`);
        return { ...parsed, watching: false, warning: '未能登记任务，无法跟踪状态' };
      }
      if (parsed.sessionId) {
        try { registry.linkSession?.(task.id, { sessionId: parsed.sessionId }); }
        catch (e) { log.warn(`任务 #${task.id} 关联会话失败，监督器将重试：${e.message}`); }
      }
      const result = { ...parsed, cwd: parsed.cwd || cwd, taskId: task.id, watching: true };
      ctx.control?.register(result, ctx);
      log.info(`spawn_agent → ${parsed.paneId} (${parsed.cwd || cwd}) 任务 #${task.id}`);
      return result;
    },
  },

  /* ---- 后台任务：派出去以后靠这里看进度，不要靠猜 ---- */
  task_list: {
    name: 'task_list',
    parallelSafe: true,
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
    parallelSafe: true,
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
    parallelSafe: true,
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
    parallelSafe: true,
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
    mutating: true,
    description: '给 Jira 问题加评论（markdown）。属于写操作，调用后会生成审批单等待用户 /approve。',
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
    parallelSafe: true,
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
    mutating: true,
    description: '执行 Jira 状态流转（写操作，调用后会生成审批单等待用户 /approve）。',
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
    mutating: true,
    description: '更新 Jira 问题字段（写操作，调用后会生成审批单等待用户 /approve）。',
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
    parallelSafe: true,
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

/** Anthropic-format tool definitions for the named subset. */
export function toolDefsFor(names) {
  return names.map((n) => {
    if (!Object.hasOwn(TOOL_DEFS, n)) throw new Error(`未知工具: ${n}`);
    const def = TOOL_DEFS[n];
    return { name: def.name, description: def.description, input_schema: def.input_schema };
  });
}

export function isParallelSafe(name, input) {
  const flag = Object.hasOwn(TOOL_DEFS, name) ? TOOL_DEFS[name].parallelSafe : false;
  return typeof flag === 'function' ? Boolean(flag(input)) : flag === true;
}

export function needsApproval(def, input, ctx = {}) {
  const exempt = ctx.approvalExemptTools ?? config.agent.approvalExemptTools;
  if (exempt.includes(def.name)) return false;
  return typeof def.mutating === 'function' ? Boolean(def.mutating(input, ctx)) : def.mutating === true;
}

function isBypassed(name, ctx) {
  return ctx.bypassApproval === true || (Array.isArray(ctx.bypassApproval) && ctx.bypassApproval.includes(name));
}

/**
 * Execute a tool, always returning a JSON-serialisable value.
 *
 * Mutating tools are intercepted by the approval gate unless `ctx.bypassApproval`
 * is explicitly set (used by `/approve` after user confirmation, or by the
 * guarded `/selfedit` pipeline).
 */
export async function runTool(name, input, ctx = {}) {
  if (Array.isArray(ctx.allowedTools) && !ctx.allowedTools.includes(name)) {
    return { error: `工具 ${name} 不在当前 agent 允许列表中`, isError: true };
  }
  if (!Object.hasOwn(TOOL_DEFS, name)) return { error: `未知工具: ${name}` };
  const def = TOOL_DEFS[name];

  try {
    let args = input ?? {};
    // Scheduled launches and proxy tool calls bypass the /new command.
    // Resolve before approval so its preview names the actual model.
    if (name === 'spawn_agent' && args.model) {
      const { model, error } = await resolveModel(args.agent || config.spawn.agent, args.model, ctx.listModels);
      if (error) return { ok: false, error };
      if (ctx.approved && model !== args.model) {
        return { ok: false, error: '审批时的模型已不可用，未启动。请重新选择模型并发起审批。' };
      }
      args = { ...args, model };
    }
    const gateOn = ctx.approvalGate ?? config.agent.approvalGate;
    if (gateOn && !isBypassed(name, ctx) && needsApproval(def, args, ctx)) {
      const prepared = await def.prepareApproval?.(args, ctx);
      if (prepared?.error) return { error: prepared.error };
      const mgr = ctx.approvals ?? defaultApprovals;
      const rec = mgr.request({
        chatId: ctx.chatId,
        openId: ctx.openId ?? null,
        tool: name,
        input: prepared?.input ?? args,
      });
      log.info(`写操作拦截待审批 #${rec.id}: ${rec.summary}`);
      try {
        await ctx.sendText?.(ctx.chatId, formatApprovalNotice(rec));
      } catch (err) {
        log.warn(`审批 #${rec.id} 通知发送失败: ${err?.message ?? err}`);
      }
      return {
        pendingApproval: true,
        approvalId: rec.id,
        summary: rec.summary,
        instruction: '系统已直接把审批详情发给用户，你只需一句话提示等待确认。',
      };
    }

    const out = await def.run(args, ctx);
    return out ?? { ok: true };
  } catch (err) {
    log.warn(`工具 ${name} 失败: ${err?.message ?? err}`);
    return { error: String(err?.message ?? err).slice(0, 800) };
  }
}
