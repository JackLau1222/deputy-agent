import { config } from './config.js';
import { log } from './log.js';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds.
 * Capped so a bogus header can never stall the process indefinitely.
 */
export function parseRetryAfterMs(header, maxMs = 60_000) {
  if (!header) return null;
  const trimmed = String(header).trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(Math.round(secs * 1000), maxMs);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), maxMs);
  }
  return null;
}

/**
 * Build the Anthropic Messages request body, optionally attaching ephemeral
 * prompt-cache breakpoints on the system prompt and the last tool definition.
 */
export function buildRequestBody({
  model = config.llm.model,
  maxTokens = config.llm.maxTokens,
  system,
  messages,
  tools,
  toolChoice,
  promptCache = config.llm.promptCache,
}) {
  const body = {
    model,
    max_tokens: maxTokens,
    messages,
  };

  if (system) {
    body.system = promptCache
      ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
      : system;
  }

  if (tools?.length) {
    body.tools = promptCache
      ? tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t))
      : tools;
  }
  if (toolChoice !== undefined) body.tool_choice = toolChoice;

  return body;
}

/**
 * One turn against the gateway (Anthropic Messages protocol).
 * Retries 429/5xx and network/timeout errors with exponential backoff (and
 * Retry-After when present). Non-retryable 4xx errors fail immediately.
 */
export async function createMessage({
  model,
  system,
  messages,
  tools,
  toolChoice,
  maxTokens,
  promptCache = config.llm.promptCache,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  maxAttempts = 4,
  signal,
}) {
  const body = buildRequestBody({ model: model || undefined, system, messages, tools, toolChoice, maxTokens, promptCache });

  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.llm.timeoutMs);
    try {
      const res = await fetchImpl(`${config.llm.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.llm.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`llm ${res.status}: ${text.slice(0, 600)}`);
        err.status = res.status;
        if (res.status === 429 || res.status >= 500) {
          err.retryable = true;
          lastError = err;
          if (attempt === maxAttempts) break;
          const retryAfter = parseRetryAfterMs(res.headers?.get?.('retry-after'));
          const waitMs = retryAfter ?? 1000 * 2 ** (attempt - 1) + Math.random() * 400;
          log.warn(`LLM 暂时失败(${res.status})，第 ${attempt}/${maxAttempts} 次重试（等待 ${Math.round(waitMs)}ms）`);
          await sleepImpl(waitMs);
          continue;
        }
        err.retryable = false;
        throw err;
      }

      return await res.json();
    } catch (err) {
      if (err?.retryable === false) throw err;
      lastError = err?.name === 'AbortError'
        ? new Error(`llm 超时（${config.llm.timeoutMs}ms）`)
        : err;
      if (attempt === maxAttempts) break;
      log.warn(`LLM 调用异常，第 ${attempt}/${maxAttempts} 次重试：${lastError.message}`);
      await sleepImpl(1000 * 2 ** (attempt - 1) + Math.random() * 400);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error('llm 调用失败');
}

/** Concatenate the visible text blocks of a response. */
export function textOf(content = []) {
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/** Remove internal thinking blocks when extracting visible response content. */
export function stripThinking(content = []) {
  return content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
}
