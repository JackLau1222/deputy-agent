import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { config, CLI_BACKENDS, ALL_BACKENDS } from './config.js';
import { runGrouped } from './proc.js';

export { CLI_BACKENDS, ALL_BACKENDS };
const flag = (key, value) => value ? [key, String(value)] : [];
const turns = (n) => Number.isInteger(n) && n > 0 ? ['--max-turns', String(n)] : [];

export function buildGrokArgs({ prompt, cwd, sessionId, model, permissionMode, maxTurns } = {}) {
  const text = String(prompt ?? '');
  return [...(text.startsWith('-') ? [`--single=${text}`] : ['-p', text]), '--output-format', 'json',
    ...flag('--cwd', cwd), ...flag('-r', sessionId), ...flag('-m', model),
    ...flag('--permission-mode', permissionMode), ...turns(maxTurns)];
}

export function buildClaudeArgs({ prompt, sessionId, model, permissionMode, maxTurns }) {
  return ['-p', '--output-format', 'json', ...flag('-r', sessionId), ...flag('--model', model),
    ...flag('--permission-mode', permissionMode), ...turns(maxTurns), '--', String(prompt ?? '')];
}

export function buildCodexArgs({ prompt, cwd, sessionId, model, sandbox }) {
  const common = ['--json', '--skip-git-repo-check'];
  return sessionId
    ? ['exec', 'resume', ...common, ...flag('-c', sandbox && `sandbox_mode=${JSON.stringify(sandbox)}`),
      ...flag('-m', model), sessionId, '--', String(prompt ?? '')]
    : ['exec', ...common, ...flag('-s', sandbox), ...flag('-C', cwd), ...flag('-m', model), '--', String(prompt ?? '')];
}

export function buildCustomArgs({ argsTemplate = ['{prompt}'], prompt, cwd, model, sessionId }) {
  if (!Array.isArray(argsTemplate) || !argsTemplate.every((s) => typeof s === 'string')) {
    throw new Error('AGENT_CUSTOM_ARGS_JSON 必须是 JSON 字符串数组');
  }
  const values = { prompt, cwd, model, session: sessionId };
  return argsTemplate.map((s) => s.replace(/\{(prompt|cwd|model|session)\}/g, (_, key) => values[key] ?? ''));
}

function normalize(payload) {
  const u = payload.usage ?? {};
  return {
    text: (typeof payload.text === 'string' ? payload.text : typeof payload.result === 'string' ? payload.result : '').trim(),
    sessionId: payload.sessionId ?? payload.session_id ?? null,
    steps: Number(payload.num_turns) || 1,
    usage: {
      tokensIn: Number(u.input_tokens ?? u.inputTokens ?? 0),
      tokensOut: Number(u.output_tokens ?? u.outputTokens ?? 0),
      cacheRead: Number(u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0),
      cacheCreation: Number(u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0),
    },
    isError: Boolean(payload.is_error),
    stopReason: payload.stopReason ?? payload.subtype ?? '',
  };
}

function parseJsonOutput(stdout, backend) {
  const raw = String(stdout ?? '').trim();
  if (!raw) throw new Error(`${backend} CLI 未返回任何输出`);
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    const end = raw.lastIndexOf('}');
    // Work back past unrelated log lines (which may contain braces themselves).
    for (const match of raw.matchAll(/(?:^|\n)[^\n{]*\{/g)) {
      const start = match.index + match[0].length - 1;
      try { payload = JSON.parse(raw.slice(start, end + 1)); break; } catch { /* try next line */ }
    }
    if (!payload) throw new Error(`${backend} CLI 输出不是有效 JSON：${raw.slice(0, 300)}`);
  }
  return normalize(payload);
}
export const parseGrokOutput = (stdout) => parseJsonOutput(stdout, 'grok');
export const parseClaudeOutput = (stdout) => parseJsonOutput(stdout, 'claude');

export function parseCodexOutput(stdout) {
  const result = normalize({});
  const messages = [], warnings = [], errors = [];
  let completed = 0, failed = false;
  for (const line of String(stdout ?? '').split('\n')) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    switch (ev?.type) {
      case 'thread.started': result.sessionId = ev.thread_id; break;
      case 'item.completed':
        if (ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') messages.push(ev.item.text);
        if (ev.item?.type === 'error') warnings.push(ev.item.message || '未知错误');
        break;
      case 'turn.completed':
        completed++;
        result.usage.tokensIn += Number(ev.usage?.input_tokens) || 0;
        result.usage.tokensOut += Number(ev.usage?.output_tokens) || 0;
        result.usage.cacheRead += Number(ev.usage?.cached_input_tokens) || 0;
        break;
      case 'turn.failed':
        failed = true;
        errors.push(ev.error?.message || ev.message || '本轮失败');
        break;
      case 'error': errors.push(ev.message || ev.error?.message || '未知错误'); break;
    }
  }
  result.steps = completed || 1;
  result.text = messages.join('\n').trim();
  result.isError = failed || (!messages.length && (errors.length > 0 || !completed));
  if (result.isError) result.stopReason = [...errors, ...warnings].join('\n') || '未收到有效的 Codex 结果';
  return result;
}

export function parseCustomOutput(stdout) {
  const raw = String(stdout ?? '').trim();
  try {
    const p = JSON.parse(raw);
    if (typeof p?.text === 'string' || typeof p?.result === 'string') return normalize(p);
  } catch { /* plain stdout is supported */ }
  return normalize({ text: raw });
}

export function defaultModelFor(backend, cfg = config) {
  return (backend === 'llm' ? cfg.llm : cfg.cliAgents?.[backend])?.model || '';
}

export function chatSettings(store, chatId, cfg = config) {
  const saved = store.getJson(`chat:backend:${chatId}`);
  const backend = ALL_BACKENDS.includes(saved) ? saved : cfg.backend;
  const modelKey = `chat:model:${backend}:${chatId}`;
  const override = store.getJson(modelKey);
  return { backend, model: override || defaultModelFor(backend, cfg), modelKey, override };
}

export function detectInstalledBackends(cfg = config, accessSyncImpl = fs.accessSync) {
  const available = { llm: Boolean(cfg.llm?.apiKey) };
  for (const backend of CLI_BACKENDS) {
    const bin = cfg.cliAgents?.[backend]?.bin;
    const paths = !bin ? [] : bin.includes('/') ? [bin]
      : (process.env.PATH || '').split(path.delimiter).map((dir) => path.join(dir, bin));
    available[backend] = paths.some((p) => {
      try { accessSyncImpl(p, fs.constants.X_OK); return true; } catch { return false; }
    });
  }
  return available;
}

const modelCache = new Map();
export async function listGrokModels({ bin = config.cliAgents.grok.bin, runImpl = runGrouped } = {}) {
  const cached = modelCache.get(bin);
  if (cached?.expires > Date.now()) return cached.models;
  try {
    const res = await runImpl(bin, ['models'], { timeoutMs: 5000 });
    if (res.code !== 0 || res.timedOut || res.error) return [];
    const models = [...res.stdout.matchAll(/^\s*[-*]\s+(\S+)(?:\s+\(default\))?[ \t]*$/gm)].map((m) => m[1]);
    modelCache.set(bin, { models, expires: Date.now() + 300_000 });
    return models;
  } catch { return []; }
}

const builders = { grok: buildGrokArgs, claude: buildClaudeArgs, codex: buildCodexArgs, custom: buildCustomArgs };
const parsers = { grok: parseGrokOutput, claude: parseClaudeOutput, codex: parseCodexOutput, custom: parseCustomOutput };

export const MODULE_AI_SANDBOX_PREFIX = 'deputy-mod-ai-';

export function buildRestrictedCliArgs(backend, { promptFile, systemFile, cwd, model } = {}) {
  // Before enabling ai.enabled for Grok, verify locally that --tools "" disables all built-ins.
  // Add --disallowed-tools if a future binary ignores the empty list.
  if (backend === 'grok') return ['--prompt-file', promptFile, ...flag('--system-prompt-file', systemFile),
    '--output-format', 'json', '--cwd', cwd, '--tools', '', '--permission-mode', 'plan', '--max-turns', '1',
    '--no-memory', '--no-subagents', '--disable-web-search', ...flag('-m', model)];
  if (backend === 'claude') return ['-p', '--output-format', 'json', '--tools', '', '--permission-mode', 'plan',
    '--max-turns', '1', '--no-session-persistence', ...flag('--model', model)];
  if (backend === 'codex') return ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-C', cwd, ...flag('-m', model), '-'];
  throw new Error('不支持此受限后端');
}

export async function runCliAgent({ backend, prompt, systemPrompt = '', restricted = false, timeoutMs, signal, cwd, sessionId, model, cfg = config, runImpl = runGrouped }) {
  if (!CLI_BACKENDS.includes(backend)) throw new Error(`不支持的 CLI 后端：${backend}`);
  const settings = cfg.cliAgents[backend];
  if (!settings?.bin) throw new Error(`尚未配置 ${backend} CLI 路径`);
  cwd ??= cfg.workspace;
  const opts = { ...settings, prompt, cwd, sessionId, model: model ?? settings.model };
  if (restricted && backend === 'custom') throw new Error('不支持此受限后端');
  if (backend === 'custom') {
    try { opts.argsTemplate = JSON.parse(settings.argsJson ?? '["{prompt}"]'); }
    catch { throw new Error('AGENT_CUSTOM_ARGS_JSON 不是有效的 JSON'); }
  }
  const { bin } = settings;
  timeoutMs ??= settings.timeoutMs;
  let res, sandbox;
  try {
    const options = { cwd, timeoutMs, ...(signal ? { signal } : {}) };
    if (restricted) {
      sessionId = undefined;
      sandbox = fs.mkdtempSync(path.join(os.tmpdir(), MODULE_AI_SANDBOX_PREFIX));
      options.cwd = opts.cwd = sandbox;
      if (backend === 'grok') {
        opts.promptFile = path.join(sandbox, 'prompt.txt');
        fs.writeFileSync(opts.promptFile, prompt, { mode: 0o600 });
        if (systemPrompt) {
          opts.systemFile = path.join(sandbox, 'system.txt');
          fs.writeFileSync(opts.systemFile, systemPrompt, { mode: 0o600 });
        }
      } else options.input = systemPrompt ? systemPrompt + '\n\n' + prompt : prompt;
    }
    const args = restricted ? buildRestrictedCliArgs(backend, opts) : builders[backend](opts);
    res = await runImpl(bin, args, options);
    if (res.error) throw res.error;
  } catch (e) { throw new Error(`无法启动 ${backend} CLI (${bin}): ${e.message}`); }
  finally { if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true }); }
  if (res.timedOut) throw new Error(`${backend} CLI 执行超时（${Math.round(timeoutMs / 1000)}s）`);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().slice(-500);
    if (backend === 'grok' && sessionId && /open in another grok process/i.test(detail)) {
      throw new Error(`Grok 会话 ${sessionId.slice(0, 8)} 正被其他进程占用，指令未发送。请在原窗口继续，或退出该会话后重试。`);
    }
    throw new Error(`${backend} CLI 退出异常(${res.code ?? res.signal})${detail ? `：${detail}` : ''}`);
  }
  const { isError, stopReason, ...parsed } = parsers[backend](res.stdout);
  if (isError) throw new Error(`${backend} CLI 返回错误：${backend === 'codex' ? stopReason : parsed.text || stopReason || '未知错误'}`);
  return { ...parsed, truncated: false, recovered: false };
}
