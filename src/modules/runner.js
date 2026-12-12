import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runGrouped } from '../proc.js';

export const MAX_OUTPUTS_PER_RUN = 20;
export const MAX_MARKDOWN_CHARS = 6000;
export const MAX_REPLY_CONTEXT_BYTES = 2048;
export const MAX_STDOUT_BYTES = 2 * 1024 * 1024;

function normalize(item) {
  const { kind = 'alert', priority = 'normal', title = '模块通知', markdown, replyContext } = item;
  if (!['alert', 'digest', 'notice'].includes(kind) || !['low', 'normal', 'high', 'urgent'].includes(priority)
    || typeof title !== 'string' || typeof markdown !== 'string' || !markdown.trim()) throw new Error('模块消息格式错误');
  const suffix = '\n…（已截断）';
  const result = { kind, priority, title, markdown: markdown.length > MAX_MARKDOWN_CHARS
    ? markdown.slice(0, MAX_MARKDOWN_CHARS - suffix.length) + suffix : markdown };
  for (const key of ['dedupeKey', 'template', 'footer']) if (typeof item[key] === 'string') result[key] = item[key];
  if (replyContext != null && Buffer.byteLength(JSON.stringify(replyContext)) <= MAX_REPLY_CONTEXT_BYTES) result.replyContext = replyContext;
  return result;
}

function decode(res, timeoutMs, log) {
  const fail = error => ({ ok: false, error });
  if (res.aborted) return { ...fail('模块执行已中止'), aborted: true };
  if (res.timedOut) return { ...fail('模块执行超时（' + Math.round(timeoutMs / 1000) + 's）'), timedOut: true };
  if (res.error) return fail('无法启动模块：' + res.error.message);
  if (res.stdoutTruncated) return fail('模块输出超过大小限制（2MB）');
  if (res.code !== 0) {
    log?.debug?.('模块异常退出', res.stderr?.slice(-500));
    return fail('模块退出异常(' + (res.code ?? res.signal) + ')');
  }
  try {
    const body = JSON.parse(res.stdout);
    if (typeof body.ok !== 'boolean') return fail('模块响应缺少 ok');
    if (!body.ok) return fail(typeof body.error === 'string' ? body.error : '模块执行失败');
    return { ...body, outputs: (body.outputs ?? []).slice(0, MAX_OUTPUTS_PER_RUN).map(normalize),
      ...(body.reply ? { reply: normalize(body.reply) } : {}) };
  } catch { return fail('模块 JSON 响应格式错误'); }
}

export function createModuleRunner({ rpc, runProc = runGrouped, log, now = Date.now }) {
  const active = new Set();
  async function run({ mod, request, timeoutMs = 60000 }) {
    const ctrl = new AbortController();
    let grant;
    active.add(ctrl);
    try {
      fs.mkdirSync(mod.dataDir, { recursive: true, mode: 0o700 });
      const deadlineMs = now() + timeoutMs;
      const runId = request.runId || randomUUID();
      if (mod.ai?.enabled && rpc?.socketPath) grant = rpc.issueGrant({ moduleId: mod.id, runId,
        maxCalls: mod.ai.maxCallsPerRun, backend: mod.ai.backend, model: mod.ai.model, deadlineMs });
      const env = { DEPUTY_PROTOCOL_VERSION: '1', DEPUTY_MODULE_ID: mod.id, DEPUTY_DATA_DIR: mod.dataDir };
      for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) if (process.env[key] !== undefined) env[key] = process.env[key];
      if (mod.configPath) env.DEPUTY_CONFIG_PATH = mod.configPath;
      if (grant) Object.assign(env, { DEPUTY_RPC_SOCKET: grant.socketPath, DEPUTY_RPC_TOKEN: grant.token });
      const input = JSON.stringify({ v: 1, ...request, runId, now: now(), deadlineMs });
      const res = await runProc(mod.command[0], [...mod.command.slice(1), '--deputy-v1'], {
        cwd: mod.cwd, env, timeoutMs, maxBytes: MAX_STDOUT_BYTES, input, signal: ctrl.signal,
      });
      return decode(res, timeoutMs, log);
    } catch (err) { return { ok: false, error: '无法启动模块：' + err.message }; }
    finally {
      active.delete(ctrl);
      grant?.revoke();
    }
  }
  return { run, abortAll() { for (const ctrl of active) ctrl.abort('SIGKILL'); } };
}
