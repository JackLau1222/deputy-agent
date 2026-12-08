#!/usr/bin/env node
/**
 * 一次性定时任务 CLI。
 *
 * 只操作 state/deputy-agent.db 里的 once_tasks 表；后台 daemon 每 20 秒
 * 扫一次到期任务并发送。这里不常驻，也不改每日 Jira 日报的任何东西。
 *
 * 用法：
 *   node scripts/once.mjs add --at "2026-12-09 16:00" --text "要推的文本" [--chat oc_xxx] [--dry-run]
 *   node scripts/once.mjs list [--all]
 *   node scripts/once.mjs cancel <id>
 *   node scripts/once.mjs run [--dry-run]
 *
 * 通用参数：
 *   --db <path>   指定 sqlite 文件（默认 state/deputy-agent.db，测试时用临时库）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { config } from '../src/config.js';
import {
  createOnceTaskRegistry,
  formatLocalDateTime,
  localTimeZone,
  parseLocalDateTime,
} from '../src/once-tasks.js';

const USAGE = `用法：
  node scripts/once.mjs add --at "YYYY-MM-DD HH:MM" --text "消息" [--chat oc_xxx] [--dry-run]
  node scripts/once.mjs list [--all]
  node scripts/once.mjs cancel <id>
  node scripts/once.mjs run [--dry-run]

通用：--db <path>  指定 sqlite 文件（默认 state/deputy-agent.db）`;

const STATUS_LABEL = {
  pending: '待触发',
  sending: '发送中',
  fired: '已发送',
  missed: '已错过',
  failed: '发送失败',
  canceled: '已取消',
};

function fail(message) {
  console.error(`❌ ${message}`);
  console.error('');
  console.error(USAGE);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  const takesValue = new Set(['at', 'text', 'chat', 'db']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      out._.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (takesValue.has(key)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) fail(`${arg} 缺少值`);
      out[key] = value;
      i += 1;
      continue;
    }
    if (key === 'dry-run' || key === 'all' || key === 'help') {
      out[key] = true;
      continue;
    }
    fail(`未知参数 ${arg}`);
  }
  return out;
}

function oneLine(text, max = 50) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function indent(text, prefix = '          ') {
  return String(text)
    .split('\n')
    .map((line) => prefix + line)
    .join('\n');
}

function openDb(opts) {
  const dbPath = path.resolve(opts.db || path.join(config.dataDir, 'deputy-agent.db'));
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  return { dbPath, db: createStore(dbPath) };
}

function rowLine(row) {
  const status = STATUS_LABEL[row.status] ?? row.status;
  const chat = row.chat_id ? ` → ${row.chat_id}` : '';
  return `  ${row.id}  ${formatLocalDateTime(row.due_at)}  ${status}  ${oneLine(row.text)}${chat}`;
}

function commandAdd(opts, registry) {
  if (!opts.at) fail('缺少 --at，例如 --at "2026-12-09 16:00"');
  if (!opts.text) fail('缺少 --text，例如 --text "该喝水了"');

  const parsed = parseLocalDateTime(opts.at);
  if (parsed.error) fail(parsed.error);

  const chatId = opts.chat || config.adminChatId || null;
  const now = Date.now();

  if (opts['dry-run']) {
    console.log('[dry-run] 将新增一次性任务（不写盘、不发消息）');
    console.log(`  触发时间  ${parsed.text}（${localTimeZone()}）`);
    console.log(`  投递会话  ${chatId || '(触发时回落到 ADMIN_CHAT_ID / 最近会话)'}`);
    console.log(`  消息文本  ${opts.text}`);
    console.log(`  已经过去  ${parsed.ms < now ? '是（宽限期内会立即补发，超出宽限则标为错过）' : '否'}`);
    return 0;
  }

  const row = registry.add({ at: parsed.ms, text: opts.text, chatId });
  console.log(`✅ 已登记一次性任务 ${row.id}`);
  console.log(`   触发时间  ${formatLocalDateTime(row.due_at)}（${localTimeZone()}）`);
  console.log(`   投递会话  ${row.chat_id || '(触发时回落)'}`);
  console.log(`   消息文本  ${oneLine(row.text, 80)}`);
  if (row.due_at < now) {
    console.log('   注意      这条时间已经过去：宽限期内会补发一次，超出宽限则不发送');
  }
  return 0;
}

function commandList(opts, registry) {
  const rows = opts.all ? registry.all(200) : registry.pending(100);
  if (!rows.length) {
    console.log(opts.all ? '还没有任何一次性任务。' : '没有待触发的一次性任务。');
    return 0;
  }
  console.log(`一次性任务（${opts.all ? '全部' : '待触发'}，时区 ${localTimeZone()}）：`);
  console.log('  id        触发时间           状态      内容');
  for (const row of rows) console.log(rowLine(row));
  return 0;
}

function commandCancel(opts, registry) {
  const id = opts._[1];
  if (!id) fail('用法：node scripts/once.mjs cancel <id>');

  const res = registry.cancel(id);
  if (res.ok) {
    console.log(`✅ 已取消 ${res.task.id}（原定 ${formatLocalDateTime(res.task.due_at)}）`);
    return 0;
  }
  if (res.reason === 'not-found') {
    console.error(`❌ 没有找到任务 ${id}（用 list 看 id）`);
    return 1;
  }
  if (res.reason === 'not-pending') {
    console.error(`❌ 任务 ${id} 当前状态是「${STATUS_LABEL[res.task.status] ?? res.task.status}」，只有待触发的能取消`);
    return 1;
  }
  console.error(`❌ 取消失败（${res.reason}），可能刚好被触发，请用 list 确认`);
  return 1;
}

async function commandRun(opts, registry, db) {
  const dryRun = Boolean(opts['dry-run']);
  // Deliberately no recoverStale() here: the daemon is normally running and
  // may be mid-send, and that recovery would flip its in-flight row to
  // `fired`. Recovery belongs to process startup only.

  let send;
  if (!dryRun) {
    const feishu = await import('../src/feishu.js');
    send = (chatId, text) => feishu.sendText(chatId, text);
  }

  const outcomes = await registry.runDue({
    send,
    resolveChatId: () => config.adminChatId || db.getJson('last_chat_id'),
    dryRun,
  });

  if (!outcomes.length) {
    console.log(dryRun ? '[dry-run] 当前没有到期的一次性任务。' : '当前没有到期的一次性任务。');
    return 0;
  }

  let failed = 0;
  for (const o of outcomes) {
    const when = formatLocalDateTime(o.task.due_at);
    if (o.action === 'would-send' || o.action === 'would-send-late') {
      console.log(`[dry-run] 本应发送 ${o.task.id}`);
      console.log(`          原定 ${when} · 会话 ${o.chatId || '(无可用会话)'}`);
      console.log('          内容：');
      console.log(indent(o.text));
    } else if (o.action === 'would-miss') {
      console.log(`[dry-run] 本应标记为错过 ${o.task.id}（原定 ${when}，已超出补发宽限）`);
      console.log('          不会发送任何消息');
    } else if (o.action === 'sent' || o.action === 'sent-late') {
      console.log(`✅ 已发送 ${o.task.id} → ${o.chatId}（原定 ${when}${o.action === 'sent-late' ? '，补发' : ''}）`);
    } else if (o.action === 'missed') {
      console.log(`⏭ 已标记错过 ${o.task.id}（原定 ${when}，超出补发宽限，未发送）`);
    } else if (o.action === 'no-chat') {
      console.log(`⚠️ 没有投递会话，暂不发送 ${o.task.id}（宽限期内下个 tick 会重试）`);
    } else if (o.action === 'failed') {
      failed += 1;
      console.log(`❌ 发送失败 ${o.task.id}：${o.error}`);
    }
  }
  if (dryRun) console.log('\n[dry-run] 以上均为预演，未写状态、未调用飞书。');
  return failed ? 1 : 0;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const command = opts._[0];

  if (opts.help || command === 'help') {
    console.log(USAGE);
    return 0;
  }
  if (!command) {
    console.log(USAGE);
    return 1;
  }

  const { db } = openDb(opts);
  const registry = createOnceTaskRegistry(db, { graceMs: config.schedule.onceGraceMs });

  try {
    if (command === 'add') return commandAdd(opts, registry);
    if (command === 'list' || command === 'ls') return commandList(opts, registry);
    if (command === 'cancel' || command === 'rm') return commandCancel(opts, registry);
    if (command === 'run') return await commandRun(opts, registry, db);
    fail(`未知子命令 ${command}`);
    return 1;
  } finally {
    db.close();
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`❌ ${err?.message ?? err}`);
    process.exitCode = 1;
  });
