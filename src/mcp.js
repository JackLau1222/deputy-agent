import { log } from './log.js';

/**
 * Minimal MCP client for streamable-HTTP servers.
 *
 * Two shapes exist in the wild and both are handled here:
 *  - stateless (lark-mcp): every POST spins up a fresh server, no session id
 *  - stateful  (mcp-atlassian): `initialize` returns `mcp-session-id`, which
 *    every later request must echo back in a header
 */
/**
 * Split an SSE body into event payloads.
 *
 * Lines are CRLF-terminated and a single JSON-RPC frame may be spread over
 * several `data:` lines — using `.`/`$` against a raw `\r` would silently match
 * nothing, so normalise the line breaks first and accumulate per event block.
 */
export function parseSseEvents(text) {
  const events = [];
  let data = [];
  const flush = () => {
    if (data.length) {
      events.push(data.join('\n'));
      data = [];
    }
  };
  for (const line of text.split(/\r?\n/)) {
    if (line === '') {
      flush();
      continue;
    }
    const m = line.match(/^data:\s?(.*)$/);
    if (m) data.push(m[1]);
  }
  flush();
  return events;
}

async function readRpcResponse(res) {
  const contentType = res.headers.get('content-type') || '';
  const sessionId = res.headers.get('mcp-session-id') || undefined;

  if (res.status === 202 || res.status === 204) return { body: null, sessionId };

  const text = await res.text();
  if (!text.trim()) return { body: null, sessionId };

  if (contentType.includes('text/event-stream')) {
    let last = null;
    for (const payload of parseSseEvents(text)) {
      try {
        last = JSON.parse(payload);
      } catch {
        /* ignore frames that aren't pure JSON */
      }
    }
    return { body: last, sessionId };
  }

  return { body: JSON.parse(text), sessionId };
}

export class McpClient {
  constructor({ name, url, timeoutMs = 120_000 }) {
    this.name = name;
    this.url = url;
    this.timeoutMs = timeoutMs;
    this.sessionId = undefined;
    this.tools = [];
    this.nextId = 1;
  }

  /**
   * The server keeps sessions in memory and evicts idle ones. A long-lived
   * client that never re-initialises then gets `404 Session not found` — which
   * is what silently killed the 2026-12-02 08:00 Jira digest after the session
   * had been idle overnight. Recover by re-initialising and retrying once.
   */
  #sessionLost(res, body) {
    if (res.status !== 404) return false;
    const text = `${body?.error?.message ?? ''} ${JSON.stringify(body ?? '')}`;
    return /session/i.test(text);
  }

  async #request(payload, { expectResponse = true, allowReinit = true } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;

    const res = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const { body, sessionId } = await readRpcResponse(res);
    if (sessionId) this.sessionId = sessionId;

    if (allowReinit && this.#sessionLost(res, body)) {
      log.warn(`MCP[${this.name}] 会话已失效，重新初始化后重试`);
      this.sessionId = undefined;
      await this.init();
      return this.#request(payload, { expectResponse, allowReinit: false });
    }

    if (!res.ok) {
      throw new Error(`[${this.name}] HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
    }
    if (body?.error) {
      throw new Error(`[${this.name}] RPC ${body.error.code}: ${body.error.message}`);
    }
    return expectResponse ? body?.result : null;
  }

  async init() {
    await this.#request({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'deputy-agent', version: '0.1.0' },
      },
    }, { allowReinit: false });
    await this.#request(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { expectResponse: false, allowReinit: false },
    );
    const listed = await this.#request({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'tools/list',
      params: {},
    });
    this.tools = listed?.tools ?? [];
    log.info(`MCP[${this.name}] 已连接，${this.tools.length} 个工具${this.sessionId ? '（有状态会话）' : ''}`);
    return this;
  }

  has(name) {
    return this.tools.some((t) => t.name === name);
  }

  async callTool(name, args = {}) {
    const result = await this.#request({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'tools/call',
      params: { name, arguments: args },
    });

    const blocks = result?.content ?? [];
    const text = blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();

    return { isError: Boolean(result?.isError), text: text || JSON.stringify(result ?? null) };
  }
}

/** Serialized init so sub-agents and the scheduler share one connection each. */
export async function connectAll(urls) {
  const lark = await new McpClient({ name: 'lark', url: urls.lark }).init();
  const atlassian = await new McpClient({ name: 'atlassian', url: urls.atlassian }).init();
  return { lark, atlassian };
}
