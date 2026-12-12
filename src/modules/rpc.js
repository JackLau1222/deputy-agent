import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function parseAnswer(text) {
  for (const candidate of [text, text.match(/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/i)?.[1], text.match(/\{[\s\S]*\}/)?.[0]]) {
    if (candidate) try { return JSON.parse(candidate); } catch { /* try next representation */ }
  }
  return null;
}

export function createDefaultCompleteAi({ config, createMessage, runCliAgent }) {
  return async ({ prompt, system, backend, model, maxTokens, timeoutMs, signal }) => {
    backend ||= config.backend || 'llm';
    model ||= (backend === 'llm' ? config.llm : config.cliAgents?.[backend])?.model;
    if (backend === 'llm') {
      const res = await createMessage({ system, model, maxTokens, messages: [{ role: 'user', content: prompt }],
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), maxAttempts: 1 });
      const u = res.usage || {};
      return { backend, model, text: res.content.filter(x => x.type === 'text').map(x => x.text).join('\n'),
        usage: { tokensIn: u.input_tokens, tokensOut: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheCreation: u.cache_creation_input_tokens } };
    }
    if (!['grok', 'claude', 'codex'].includes(backend)) throw new Error('不支持此受限后端');
    const res = await runCliAgent({ backend, model, prompt, systemPrompt: system, restricted: true, timeoutMs, signal });
    return { backend, model, text: res.text, usage: res.usage };
  };
}

export function createModuleRpcServer({ completeAi, store, log, maxConcurrency = 2, defaultTimeoutMs = 120000, now = Date.now }) {
  const grants = new Map();
  const waiting = [];
  let busy = 0;
  let socketDir, socketPath, server;

  function issueGrant({ moduleId, runId, maxCalls = 10, backend, model, deadlineMs }) {
    const token = crypto.randomBytes(32).toString('hex');
    const grant = { moduleId, runId, remaining: maxCalls, backend, model, deadlineMs, controllers: new Set(), revoked: false };
    function revoke() {
      grant.revoked = true;
      grants.delete(token);
      for (const ctrl of grant.controllers) ctrl.abort('SIGKILL');
    }
    grants.set(token, { grant, revoke });
    return { token, socketPath, revoke };
  }

  function authenticate(header = '') {
    if (!header.startsWith('Bearer ')) return;
    const value = Buffer.from(header.slice(7));
    for (const [token, { grant }] of grants) {
      if (value.length === token.length && crypto.timingSafeEqual(value, Buffer.from(token))) return grant;
    }
  }

  function acquire(signal) {
    if (busy < maxConcurrency) {
      busy++;
      return true;
    }
    return new Promise(resolve => {
      function cancel() {
        waiting.splice(waiting.indexOf(admit), 1);
        resolve(false);
      }
      function admit() {
        signal.removeEventListener('abort', cancel);
        resolve(true);
      }
      waiting.push(admit);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  async function handle(req, res) {
    function respond(status, data) {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? data : { ok: false, error: data }));
    }
    if (req.method !== 'POST' || req.url !== '/v1/ai/complete') return respond(404, '接口不存在');
    const grant = authenticate(req.headers.authorization);
    if (!grant) return respond(401, '未授权');
    const chunks = [];
    let size = 0, body;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 256 * 1024) {
        req.resume();
        return respond(413, '请求过大');
      }
      chunks.push(chunk);
    }
    try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return respond(400, '无效 JSON'); }
    if (typeof body?.prompt !== 'string' || !body.prompt.trim()) return respond(400, '缺少提示词');
    if (grant.revoked || res.destroyed) return respond(401, '授权已撤销');
    const remaining = () => grant.deadlineMs - now();
    if (remaining() < 10000) return respond(504, 'insufficient deadline remaining');
    if (grant.remaining <= 0) return respond(429, '次数已用完');
    grant.remaining--;
    const ctrl = new AbortController();
    grant.controllers.add(ctrl);
    req.once('aborted', () => ctrl.abort());
    res.once('close', () => { if (!res.writableEnded) ctrl.abort(); });
    const timer = setTimeout(() => ctrl.abort('SIGKILL'), Math.min(2147483647, remaining() - 2000)).unref();
    let acquired, id;
    try {
      acquired = await acquire(ctrl.signal);
      if (grant.revoked) return respond(401, '授权已撤销');
      if (ctrl.signal.aborted || remaining() < 10000) return respond(504, 'insufficient deadline remaining');
      const agent = 'module:' + grant.moduleId;
      id = store?.startRun({ chatId: null, agent, task: agent + ' ai' });
      const backend = body.backend || grant.backend;
      const model = body.model ?? grant.model;
      const result = await completeAi({ system: body.system || '', prompt: body.prompt, json: Boolean(body.json),
        maxTokens: body.maxTokens, backend, model, signal: ctrl.signal, moduleId: grant.moduleId,
        timeoutMs: Math.min(defaultTimeoutMs, Math.max(5000, remaining() - 2000)) });
      ctrl.signal.throwIfAborted();
      const { text, usage = {} } = result;
      const { tokensIn, tokensOut, cacheRead, cacheCreation } = usage;
      store?.finishRun(id, { status: 'ok', reply: null, tokensIn, tokensOut, cacheRead, cacheCreation });
      respond(200, { ok: true, text, parsed: body.json ? parseAnswer(text) : null, usage,
        backend: result.backend ?? backend ?? '', model: result.model ?? model ?? '' });
    } catch {
      if (id != null) store.finishRun(id, { status: 'error', reply: null });
      respond(502, '模块 AI 调用失败');
    } finally {
      clearTimeout(timer);
      grant.controllers.delete(ctrl);
      if (acquired) {
        if (waiting.length) waiting.shift()();
        else busy--;
      }
    }
  }

  function close() {
    for (const { revoke } of grants.values()) revoke();
    server?.close();
    server?.closeAllConnections();
    if (socketDir) fs.rmSync(socketDir, { recursive: true, force: true });
    socketPath = socketDir = server = undefined;
  }

  async function start() {
    if (server) return;
    try {
      socketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deputy-rpc-'));
      fs.chmodSync(socketDir, 0o700);
      socketPath = path.join(socketDir, 'rpc.sock');
      if (Buffer.byteLength(socketPath) >= 100) throw new Error('模块套接字路径过长');
      server = http.createServer((req, res) => handle(req, res).catch(() => {
        log?.debug?.('模块请求中断');
        res.destroy();
      }));
      server.requestTimeout = 0;
      await new Promise((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
    } catch (err) { close(); throw err; }
  }
  return { start, close, issueGrant, get socketPath() { return socketPath; } };
}
