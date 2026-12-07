#!/usr/bin/env node
/**
 * spawn-agent — 在 herdr 里新开一个 agent，让它独立跑一项任务。
 *
 *   node scripts/spawn-agent.mjs "把 docs/design 补上 platform 层说明"
 *   node scripts/spawn-agent.mjs "跑一遍构建" --cwd ~/Workspace/herdr --split
 *   node scripts/spawn-agent.mjs "..." --name build-check --wait --json
 *
 * 走的链路（实测于 herdr 0.9.5 + dsh-tui）：
 *   tab create / pane split  →  pane run <pane> "dsh dsh-tui"  →  等 herdr 识别出 agent
 *   →  agent rename（可选，便于辨识）  →  pane run <pane> "<task>"
 *
 * 为什么不用 `herdr agent start/prompt`：`agent start --kind` 不支持 dsh-tui，
 * 而 `agent prompt` 对非 `agent start` 拉起的 agent 会报
 * "not an active named agent"。所以这里用 pane 层原语，绕开 agent 生命周期授权。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import os from 'node:os';

const DEFAULT_CMD = 'dsh dsh-tui';

function log(msg) {
  process.stderr.write(`[spawn] ${msg}\n`);
}

function herdr(args, { expectJson = true } = {}) {
  const res = spawnSync('herdr', args, { encoding: 'utf8' });
  if (res.error) throw new Error(`无法执行 herdr: ${res.error.message}`);
  const out = (res.stdout ?? '').trim();
  if (!expectJson) {
    if (res.status !== 0) {
      throw new Error(`herdr ${args.join(' ')} 失败(${res.status})${res.stderr ? `：${res.stderr.trim().slice(0, 200)}` : ''}`);
    }
    return null;
  }
  if (!out) {
    throw new Error(`herdr ${args.join(' ')} 无输出${res.stderr ? `：${res.stderr.trim().slice(0, 200)}` : ''}`);
  }
  let json;
  try {
    json = JSON.parse(out);
  } catch {
    throw new Error(`herdr 返回非 JSON：${out.slice(0, 200)}`);
  }
  if (json.error) throw new Error(`herdr: ${json.error.code} — ${json.error.message}`);
  return json.result;
}

export function sanitizeName(input, fallback) {
  const base = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const name = base || fallback;
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
    throw new Error(`agent 名字不合法："${name}"（需匹配 [a-z][a-z0-9_-]{0,31}）`);
  }
  return name;
}

/** Collapse whitespace: `pane run` presses Enter at each line break. */
export function flattenTask(task) {
  return String(task ?? '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function parseArgs(argv) {
  const opts = { task: '', cwd: '', name: '', split: false, direction: 'down', cmd: DEFAULT_CMD, wait: false, json: false, timeout: 90_000 };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--cwd') opts.cwd = argv[++i];
    else if (a === '--name' || a === '-n') opts.name = argv[++i];
    else if (a === '--cmd') opts.cmd = argv[++i];
    else if (a === '--direction' || a === '-d') opts.direction = argv[++i];
    else if (a === '--timeout') opts.timeout = Number(argv[++i]);
    else if (a === '--split') opts.split = true;
    else if (a === '--wait') opts.wait = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else rest.push(a);
  }
  opts.task = rest.join(' ').trim();
  return opts;
}

function usage() {
  return `用法: node scripts/spawn-agent.mjs "<task>" [options]

  --cwd <path>        新 agent 的工作目录（默认：当前 pane 的 cwd）
  --name <name>       agent 名字（默认 spawn-<时分秒>）
  --cmd "<command>"   启动命令（默认 "${DEFAULT_CMD}"）
  --split             在当前 pane 旁边分屏，而不是新开 tab
  --direction <d>     配合 --split：down | right（默认 down）
  --timeout <ms>      等待 agent 就绪的上限（默认 90000）
  --wait              等到任务跑完并打印输出尾部
  --json              只输出一行 JSON 结果
`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.task) {
    process.stdout.write(usage());
    process.exit(opts.task ? 0 : 1);
  }

  const task = flattenTask(opts.task);
  const name = sanitizeName(opts.name, `spawn-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}`);
  const workspaceId = process.env.HERDR_WORKSPACE_ID || '';

  // Resolve cwd explicitly. Leaving it empty used to hand the decision to
  // herdr, which silently used whatever pane happened to be focused — the bot
  // then spawned agents in unrelated checkout directories. Never do that.
  let cwd = opts.cwd ? path.resolve(opts.cwd.replace(/^~(?=$|\/)/, os.homedir())) : '';
  if (!cwd && process.env.HERDR_PANE_ID) {
    try {
      const pane = herdr(['pane', 'get', process.env.HERDR_PANE_ID]).pane;
      cwd = pane?.foreground_cwd || pane?.cwd || '';
    } catch {
      /* fall through */
    }
  }
  if (!cwd && process.env.AGENT_WORKSPACE) {
    cwd = path.resolve(process.env.AGENT_WORKSPACE);
  }
  if (!cwd) {
    throw new Error('无法确定工作目录：请用 --cwd 指定（或设置 AGENT_WORKSPACE）');
  }

  let paneId;
  let tabId;
  if (opts.split) {
    const args = ['pane', 'split', '--direction', opts.direction];
    if (cwd) args.push('--cwd', cwd);
    if (process.env.HERDR_PANE_ID) args.push('--pane', process.env.HERDR_PANE_ID);
    const out = herdr(args);
    paneId = out.pane?.pane_id ?? out.pane_id;
    tabId = out.pane?.tab_id;
  } else {
    const args = ['tab', 'create', '--no-focus', '--label', `agent:${name}`];
    if (workspaceId) args.push('--workspace', workspaceId);
    if (cwd) args.push('--cwd', cwd);
    const out = herdr(args);
    paneId = out.root_pane?.pane_id;
    tabId = out.tab?.tab_id;
  }
  if (!paneId) throw new Error('没能拿到新 pane 的 id');
  log(`已创建 ${opts.split ? '分屏' : 'tab'}：pane=${paneId}${tabId ? ` tab=${tabId}` : ''}`);

  // Boot the agent inside that pane (shell → interactive agent).
  herdr(['pane', 'run', paneId, ...opts.cmd.split(/\s+/)], { expectJson: false });
  log(`已启动：${opts.cmd}`);

  const deadline = Date.now() + opts.timeout;
  let agent = '';
  while (Date.now() < deadline) {
    await sleep(1000);
    const pane = herdr(['pane', 'list']).panes?.find((p) => p.pane_id === paneId);
    if (pane?.agent) {
      agent = pane.agent;
      break;
    }
  }
  if (!agent) throw new Error(`等待 ${opts.timeout}ms 仍未在 ${paneId} 识别到 agent`);
  log(`识别到 agent：${agent}（${((opts.timeout - (deadline - Date.now())) / 1000).toFixed(0)}s）`);

  try {
    herdr(['agent', 'rename', paneId, name]);
  } catch (err) {
    log(`改名失败（不影响运行）：${err.message}`);
  }

  herdr(['pane', 'run', paneId, task], { expectJson: false });
  log(`任务已投递`);

  if (opts.wait) {
    const waitDeadline = Date.now() + 30 * 60_000;
    let status = 'unknown';
    while (Date.now() < waitDeadline) {
      await sleep(3000);
      try {
        status = herdr(['agent', 'get', paneId]).agent?.agent_status ?? 'unknown';
      } catch {
        /* keep polling */
      }
      if (status !== 'working') break;
    }
    const tail = spawnSync('herdr', ['pane', 'read', paneId], { encoding: 'utf8' }).stdout ?? '';
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, paneId, tabId, name, cwd, status }, null, 0)}\n`);
    } else {
      process.stdout.write(`完成（状态 ${status}）\n\n${tail.split('\n').slice(-15).join('\n')}\n`);
    }
    return;
  }

  const result = { ok: true, paneId, tabId, name, cwd, agent };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(
      `已在 herdr 启动 agent「${name}」\n  pane : ${paneId}${tabId ? `\n  tab  : ${tabId}` : ''}\n  cwd  : ${cwd || '(herdr 默认)'}\n  任务 : ${task.slice(0, 120)}\n\n用 herdr agent get ${paneId} 看状态；关闭用 herdr tab close ${tabId ?? paneId}\n`,
    );
  }
}

// Only run when invoked directly — importing this module (tests) must not spawn.
const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    log(`失败：${err.message}`);
    process.exit(1);
  });
}
