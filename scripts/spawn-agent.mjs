#!/usr/bin/env node
/**
 * spawn-agent — 在 herdr 里新开一个 agent，让它独立跑一项任务。
 *
 *   node scripts/spawn-agent.mjs "把 docs/design 补上 platform 层说明"
 *   node scripts/spawn-agent.mjs "跑一遍构建" --cwd ~/Workspace/herdr --split
 *   node scripts/spawn-agent.mjs "..." --name build-check --wait --json
 *
 * Herdr 0.9.5: agent start → agent prompt；dsh 用自身的注入通道。
 * 仅在新 pane 启动不支持原生启动的 CLI 时使用 pane run，任务文本绝不交给 shell。
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import fs from 'node:fs';
import { foregroundAgent, herdrBin, nativeIdentity, panePidAsync, promptAgentAsync, writableSessionId } from '../src/herdr.js';
import { listSessions, injectPrompt } from '../src/dsh.js';

export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function resolveSpawnMode({ mode = 'auto', platform = process.platform, hasHerdr }) {
  if (mode === 'herdr' || (mode === 'auto' && hasHerdr)) return 'herdr';
  if ((mode === 'auto' || mode === 'terminal') && platform === 'darwin') return 'terminal';
  throw new Error(mode === 'auto' ? '未找到 herdr；终端窗口仅支持 macOS' :
    mode === 'terminal' ? '终端窗口模式仅支持 macOS' : `不支持的启动模式：${mode}`);
}

export function buildInteractiveAgentCmd({ agent = 'grok', bin, model, sessionId, task, cmd }) {
  // Only cmd from the operator's configuration is a shell fragment.
  if (cmd) return `${cmd} ${shellQuote(task)}`;
  if (!['grok', 'claude', 'codex'].includes(agent)) throw new Error(`不支持的交互 agent：${agent}`);
  return [shellQuote(bin || agent), ...(model ? [agent === 'claude' ? '--model' : '-m', shellQuote(model)] : []),
    ...(sessionId && agent !== 'codex' ? [agent === 'grok' ? '-s' : '--session-id', shellQuote(sessionId)] : []),
    ...(agent !== 'grok' || String(task).startsWith('-') ? ['--'] : []), shellQuote(task)].join(' ');
}

export function buildTerminalLauncherScript({ cwd, agentCmd, pidFile, doneFile, pathEnv }) {
  const searchPath = [path.join(os.homedir(), '.local/bin'), path.dirname(process.execPath),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', pathEnv].filter(Boolean).join(':');
  return `#!/bin/zsh
export PATH=${shellQuote(searchPath)}
umask 077
DONE_WRITTEN=0
RC=0
finish() {
  [ "$DONE_WRITTEN" -eq 1 ] && return
  DONE_WRITTEN=1
  printf '{"exitCode":%d,"endedAt":%s000}\\n' "$RC" "$(date +%s)" > ${shellQuote(doneFile + '.tmp')}
  mv -f ${shellQuote(doneFile + '.tmp')} ${shellQuote(doneFile)}
  rm -f ${shellQuote(pidFile)}
}
trap 'finish' EXIT
trap 'RC=129; exit 129' HUP
trap 'RC=130; exit 130' INT
trap 'RC=143; exit 143' TERM
cd ${shellQuote(cwd)} || { RC=1; exit 1; }
printf '%d\\n' "$$" > ${shellQuote(pidFile)}
${agentCmd}
RC=$?
exit "$RC"
`;
}

function executable(bin) {
  if (path.isAbsolute(bin)) {
    try { fs.accessSync(bin, fs.constants.X_OK); return true; } catch { return false; }
  }
  return process.env.PATH?.split(path.delimiter).some((dir) => {
    try { fs.accessSync(path.join(dir, bin), fs.constants.X_OK); return true; } catch { return false; }
  });
}

export function launchTerminal({ name, cwd, agent = 'grok', model, bin, task, cmd, terminalApp = 'Terminal', sessionId,
  dir = path.join(import.meta.dirname, '..', 'state', 'spawns'), openImpl = spawnSync }) {
  const startedAt = Date.now();
  const spawnId = `${startedAt}-${sanitizeName(name)}`;
  const resolvedSessionId = sessionId ?? (!cmd && ['grok', 'claude'].includes(agent) ? randomUUID() : null);
  const agentCmd = buildInteractiveAgentCmd({ agent, bin, model, sessionId: resolvedSessionId, task, cmd });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prefix = path.join(dir, spawnId);
  const scriptPath = `${prefix}.command`;
  const created = [];
  const writeNew = (file, content, mode) => {
    const fd = fs.openSync(file, 'wx', mode);
    created.push(file); // Clean up partial writes, never another launcher's file on EEXIST.
    try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
  };
  try {
    writeNew(scriptPath, buildTerminalLauncherScript({ cwd, agentCmd,
      pidFile: `${prefix}.pid`, doneFile: `${prefix}.done.json`, pathEnv: process.env.PATH }), 0o755);
    writeNew(`${prefix}.meta.json`, JSON.stringify({ agent, sessionId: resolvedSessionId, cwd, createdAt: Date.now() }), 0o600);
    const res = openImpl('open', ['-a', terminalApp, scriptPath], { encoding: 'utf8' });
    if (res.error || res.status !== 0) throw new Error(`终端启动失败：${res.error?.message || res.stderr || res.status}`);
  } catch (e) {
    for (const file of created) fs.rmSync(file, { force: true });
    throw e;
  }
  return { ok: true, mode: 'terminal', paneId: `terminal:${spawnId}`, tabId: null, name, cwd, agent, model: model || null, sessionId: resolvedSessionId, startedAt, scriptPath };
}

function log(msg) {
  process.stderr.write(`[spawn] ${msg}\n`);
}

function herdr(args, { expectJson = true } = {}) {
  const res = spawnSync(herdrBin(), args, { encoding: 'utf8', timeout: 120_000 });
  if (res.error) throw new Error(`无法执行 herdr: ${res.error.message}`);
  const out = (res.stdout ?? '').trim();
  if (!expectJson) {
    if (res.status !== 0) {
      throw new Error(`herdr ${args.join(' ')} 失败(${res.status})${res.stderr ? `：${res.stderr.trim().slice(0, 200)}` : ''}`);
    }
    return null;
  }
  if (res.status !== 0 || !out) {
    throw new Error(`herdr ${args.slice(0, 2).join(' ')} 失败：${(res.stderr || out || '无输出').trim().slice(0, 400)}`);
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
  const opts = { task: '', cwd: '', name: '', split: false, direction: 'down', cmd: '', agent: 'grok', mode: 'auto', wait: false, json: false, timeout: 90_000 };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { rest.push(...argv.slice(i + 1)); break; }
    if (a === '--cwd') opts.cwd = argv[++i];
    else if (['--agent', '--model', '--mode', '--bin'].includes(a)) opts[a.slice(2)] = argv[++i];
    else if (a === '--terminal-app') opts.terminalApp = argv[++i];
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
  opts.task = rest.join(' ');
  return opts;
}

function usage() {
  return `用法: node scripts/spawn-agent.mjs "<task>" [options]

  --cwd <path>        新 agent 的工作目录（默认：当前 pane 的 cwd）
  --name <name>       agent 名字（默认 spawn-<时分秒>）
  --mode <mode>       auto | herdr | terminal（macOS）
  --agent <agent>     grok | claude | codex | dsh（仅 herdr）
  --model <model>     指定模型
  --cmd "<command>"   自定义交互启动命令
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

export async function launchHerdr({
  agent = 'grok', model, task, name, cwd, bin, cmd, split, direction = 'down', timeout = 90_000,
}, { run = herdr, prompt = promptAgentAsync, panePid = panePidAsync, listDsh = listSessions,
  inject = injectPrompt, fileId = writableSessionId } = {}) {
  if (!['grok', 'claude', 'codex', 'dsh'].includes(agent)) throw new Error(`不支持的交互 agent：${agent}`);
  if (!cwd || !task?.trim()) throw new Error('缺少工作目录或任务描述');
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('无效的超时时间');
  const dsh = agent === 'dsh';
  let sessionId = ['grok', 'claude'].includes(agent) ? randomUUID() : null;
  const flags = [];
  if (model) flags.push(agent === 'claude' || dsh ? '--model' : '-m', model);
  if (sessionId) flags.push(agent === 'grok' ? '-s' : '--session-id', sessionId);
  const native = !dsh && !cmd && (!bin || path.basename(bin) === agent);
  const args = split ? ['pane', 'split', '--direction', direction] : ['tab', 'create', '--label', `agent:${name}`];
  args.push('--no-focus', '--cwd', cwd);
  if (split && process.env.HERDR_PANE_ID) args.push('--pane', process.env.HERDR_PANE_ID);
  if (!split && process.env.HERDR_WORKSPACE_ID) args.push('--workspace', process.env.HERDR_WORKSPACE_ID);
  // agent start selects a canonical executable by kind, from the pane's PATH.
  if (native && bin && path.isAbsolute(bin)) args.push('--env', `PATH=${path.dirname(bin)}:${process.env.PATH || ''}`);
  const created = run(args);
  const pane = created.root_pane ?? created.pane;
  const paneId = pane?.pane_id ?? created.pane_id;
  const tabId = created.tab?.tab_id ?? pane?.tab_id ?? null;
  if (!paneId) throw new Error('没能拿到新 pane 的 id');

  // Codex may write session_meta before the prompt is dispatched.
  const startedAt = Date.now();
  const deadline = startedAt + timeout;
  let ready, launchPid;
  if (native) {
    const start = ['agent', 'start', name, '--kind', agent, '--pane', paneId, '--timeout', String(timeout)];
    if (flags.length) start.push('--', ...flags);
    ready = run(start)?.agent;
  } else {
    // Only the operator's custom command is a shell fragment. No task text.
    const boot = cmd || `${shellQuote(bin || agent)}${dsh ? ' dsh-tui' : ''}`;
    const command = [boot, ...flags.map(shellQuote)].join(' ');
    if (/[\x00-\x1f\x7f]/.test(command)) throw new Error('启动参数包含控制字符');
    run(['pane', 'run', paneId, command], { expectJson: false });
  }

  for (;;) {
    if (!ready) {
      // A custom CLI and its socket may take a moment to register.
      try { ready = run(['agent', 'get', paneId])?.agent; } catch { /* not yet detected */ }
    }
    if (ready) {
      const kind = ready.agent === 'dsh-tui' ? 'dsh' : ready.agent;
      if (kind !== agent || ready.pane_id !== paneId ||
          (pane?.terminal_id && ready.terminal_id !== pane.terminal_id) ||
          (sessionId && ready.agent_session_id && ready.agent_session_id !== sessionId)) {
        throw new Error('新窗口的 agent 身份不符，未发送');
      }
      if (ready.agent_status === 'blocked') throw new Error('新窗口正在等待人工确认，未发送');
      if (['idle', 'done'].includes(ready.agent_status)) {
        const info = await panePid(paneId);
        const { pid, terminalId, error } = info;
        const executable = foregroundAgent(info);
        if (error || !Number.isSafeInteger(pid) || pid <= 0 || !ready.terminal_id ||
            (native && executable && executable !== agent) ||
            (terminalId && terminalId !== ready.terminal_id)) throw new Error('无法确认新窗口的进程身份，未发送');
        if (!dsh) {
          const { nativeId, status, identityError } = nativeIdentity(ready, run(['pane', 'list']).panes ?? []);
          if (identityError || (sessionId && nativeId && sessionId !== nativeId)) {
            throw new Error('新窗口的会话身份不符，未发送');
          }
          if (!['idle', 'done'].includes(status)) throw new Error('新窗口尚未就绪，未发送');
          launchPid = pid;
          sessionId ||= nativeId || await fileId(agent, pid);
          break;
        }
        const matches = listDsh().filter(s => s.pid === pid);
        if (pid && matches.length === 1 && matches[0].sessionId) {
          sessionId = matches[0].sessionId;
          break;
        }
      }
    }
    if (Date.now() >= deadline) throw new Error(`等待 ${timeout}ms 仍未在 ${paneId} 确认 agent 就绪`);
    ready = null;
    await sleep(500);
  }
  if (!native) {
    try { run(['agent', 'rename', paneId, name]); }
    catch (err) { log(`改名失败（不影响运行）：${err.message}`); }
  }
  const sent = dsh ? await inject(sessionId, task, { submit: true }) : await prompt(paneId, task);
  if (!sent?.ok) throw new Error(`未确认投递，请核对 ${paneId}：${sent?.error || '无响应'}`);
  // Codex may not create a rollout until the first input. Failure to observe
  // it is not a failed delivery; discovery can bind the task on a later tick.
  if (agent === 'codex' && !sessionId) {
    try {
      const { nativeId, identityError } = nativeIdentity(ready, run(['pane', 'list']).panes ?? []);
      const info = await panePid(paneId);
      if (!identityError && !info.error && info.pid === launchPid &&
          (!info.terminalId || info.terminalId === ready.terminal_id)) {
        sessionId = nativeId || await fileId(agent, launchPid);
      }
    } catch { /* already submitted; never retry */ }
  }
  return { ok: true, mode: 'herdr', paneId, tabId, terminalId: ready.terminal_id, name, cwd, agent,
    model: model || null, sessionId, startedAt };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.task.trim()) {
    process.stdout.write(usage());
    process.exit(opts.help ? 0 : 1);
  }

  const name = sanitizeName(opts.name, `spawn-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}`);
  const mode = resolveSpawnMode({ mode: opts.mode, hasHerdr: executable(herdrBin()) });

  // Resolve cwd explicitly. Leaving it empty used to hand the decision to
  // herdr, which silently used whatever pane happened to be focused — the bot
  // then spawned agents in unrelated checkout directories. Never do that.
  let cwd = opts.cwd ? path.resolve(opts.cwd.replace(/^~(?=$|\/)/, os.homedir())) : '';
  if (!cwd && mode === 'herdr' && process.env.HERDR_PANE_ID) {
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

  if (mode === 'terminal') {
    const res = launchTerminal({ ...opts, name, cwd, task: opts.task });
    process.stdout.write(opts.json ? `${JSON.stringify(res)}\n` : `已在终端窗口启动 ${res.agent}：${res.name}\n`);
    return;
  }
  const result = await launchHerdr({ ...opts, name, cwd });
  const { paneId, tabId } = result;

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
    const tail = spawnSync(herdrBin(), ['pane', 'read', paneId], { encoding: 'utf8' }).stdout ?? '';
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ...result, status })}\n`);
    } else {
      process.stdout.write(`完成（状态 ${status}）\n\n${tail.split('\n').slice(-15).join('\n')}\n`);
    }
    return;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(
      `已在 herdr 启动 agent「${name}」\n  pane : ${paneId}${tabId ? `\n  tab  : ${tabId}` : ''}\n  cwd  : ${cwd}\n  任务 : ${opts.task.slice(0, 120)}\n\n用 herdr agent get ${paneId} 看状态；关闭用 herdr tab close ${tabId ?? paneId}\n`,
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
