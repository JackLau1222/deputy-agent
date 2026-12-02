import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { parseSseEvents, McpClient } from '../src/mcp.js';

/* ------------------------------ REQ-001 ------------------------------ */

test('[REQ-001] 解析 CRLF 行尾的 SSE 帧', () => {
  const text = 'event: message\r\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":1}}\r\n\r\n';
  const events = parseSseEvents(text);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]), { jsonrpc: '2.0', id: 1, result: { ok: 1 } });
});

test('[REQ-001] 单个事件的 data 跨多行时按换行拼接', () => {
  const text = 'data: {"a":1,\ndata: "b":2}\n\n';
  const events = parseSseEvents(text);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]), { a: 1, b: 2 });
});

test('[REQ-001] 多事件各自成帧，空 body 返回空数组', () => {
  const text = 'data: {"n":1}\n\ndata: {"n":2}\n\n';
  const events = parseSseEvents(text);
  assert.equal(events.length, 2);
  assert.equal(JSON.parse(events[1]).n, 2);
  assert.deepEqual(parseSseEvents('   '), []);
});

/* ------------------------------ REQ-002 ------------------------------ */

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/mcp` });
    });
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

const TOOLS = [
  { name: 'alpha', description: 'a', inputSchema: { type: 'object', properties: {} } },
  { name: 'beta', description: 'b', inputSchema: { type: 'object', properties: {} } },
];

function sse(res, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`event: message\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`);
}

/** A server that enforces the session header, like mcp-atlassian does. */
async function startStateful() {
  const seen = [];
  const { server, url } = await listen(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: body.method, session: req.headers['mcp-session-id'] });

    if (body.method === 'initialize') {
      res.setHeader('mcp-session-id', 'sess-42');
      return sse(res, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }
    if (req.headers['mcp-session-id'] !== 'sess-42') {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Missing session ID' } }));
    }
    if (body.method === 'tools/list') {
      return sse(res, { jsonrpc: '2.0', id: body.id, result: { tools: TOOLS } });
    }
    if (body.method === 'tools/call') {
      return sse(res, {
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `called:${body.params.name}` }] },
      });
    }
    res.writeHead(404).end();
  });
  return { server, url, seen };
}

test('[REQ-002] 有状态服务：初始化后回传 session id，可列工具并调用', async () => {
  const { server, url, seen } = await startStateful();
  try {
    const client = await new McpClient({ name: 't', url }).init();
    assert.equal(client.sessionId, 'sess-42');
    assert.deepEqual(client.tools.map((t) => t.name), ['alpha', 'beta']);

    const out = await client.callTool('alpha', {});
    assert.equal(out.text, 'called:alpha');
    assert.equal(out.isError, false);

    // The session header must accompany every post-initialize request.
    const after = seen.filter((s) => s.method !== 'initialize');
    assert.ok(after.length > 0);
    assert.ok(after.every((s) => s.session === 'sess-42'));
  } finally {
    server.close();
  }
});

test('[REQ-002] 无状态服务：不带 session id 也能完成初始化与调用', async () => {
  const seen = [];
  const { server, url } = await listen(async (req, res) => {
    const body = await readBody(req);
    seen.push(req.headers['mcp-session-id'] ?? null);
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }
    if (body.method === 'tools/list') {
      return sse(res, { jsonrpc: '2.0', id: body.id, result: { tools: TOOLS } });
    }
    return sse(res, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
  });
  try {
    const client = await new McpClient({ name: 'stateless', url }).init();
    assert.equal(client.sessionId, undefined);
    assert.equal(client.tools.length, 2);
    assert.ok(seen.every((s) => s === null), '不应发送 mcp-session-id 头');
  } finally {
    server.close();
  }
});

test('[REQ-002] 服务端返回 RPC 错误时抛出可读异常', async () => {
  const { server, url } = await listen(async (req, res) => {
    const body = await readBody(req);
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }
    sse(res, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
  });
  try {
    await assert.rejects(
      () => new McpClient({ name: 'bad', url }).init(),
      /RPC -32601: Method not found/,
    );
  } finally {
    server.close();
  }
});


test('[REQ-012] 会话被服务端淘汰后自动重新初始化并重试', async () => {
  let validSession = null;
  let initCount = 0;
  let expireNext = false;

  const { server, url } = await listen(async (req, res) => {
    const body = await readBody(req);

    if (body.method === 'initialize') {
      initCount += 1;
      validSession = `sess-${initCount}`;
      res.setHeader('mcp-session-id', validSession);
      return sse(res, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } });
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }

    // Simulate the server evicting an idle session.
    if (expireNext) {
      expireNext = false;
      validSession = 'sess-evicted';
    }

    if (req.headers['mcp-session-id'] !== validSession) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({ jsonrpc: '2.0', id: 'server-error', error: { code: -32600, message: 'Session not found' } }),
      );
    }
    if (body.method === 'tools/list') {
      return sse(res, { jsonrpc: '2.0', id: body.id, result: { tools: TOOLS } });
    }
    if (body.method === 'tools/call') {
      return sse(res, {
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `ok:${body.params.name}` }] },
      });
    }
    res.writeHead(404).end();
  });

  try {
    const client = await new McpClient({ name: 'recover', url }).init();
    assert.equal(client.sessionId, 'sess-1');

    expireNext = true; // the next request will hit a dead session
    const out = await client.callTool('alpha', {});

    assert.equal(out.text, 'ok:alpha', '重试后应成功而不是抛错');
    assert.equal(initCount, 2, '应重新 initialize 一次');
    assert.equal(client.sessionId, 'sess-2', '会话 id 应更新');
  } finally {
    server.close();
  }
});
