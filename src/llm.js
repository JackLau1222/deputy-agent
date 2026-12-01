import { config } from './config.js';
import { log } from './log.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One turn against the gateway (Anthropic Messages protocol).
 * Retries 429/5xx and network errors with exponential backoff.
 */
export async function createMessage({ system, messages, tools, maxTokens }) {
  const body = {
    model: config.llm.model,
    max_tokens: maxTokens ?? config.llm.maxTokens,
    messages,
  };
  if (system) body.system = system;
  if (tools?.length) body.tools = tools;

  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.llm.timeoutMs);
    try {
      const res = await fetch(`${config.llm.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': config.llm.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`llm ${res.status}: ${text.slice(0, 600)}`);
        if (res.status === 429 || res.status >= 500) {
          lastError = err;
          log.warn(`LLM 暂时失败(${res.status})，第 ${attempt}/4 次重试`);
          await sleep(1000 * 2 ** (attempt - 1) + Math.random() * 400);
          continue;
        }
        throw err;
      }

      return await res.json();
    } catch (err) {
      lastError = err?.name === 'AbortError'
        ? new Error(`llm 超时（${config.llm.timeoutMs}ms）`)
        : err;
      if (attempt === 4) break;
      log.warn(`LLM 调用异常，第 ${attempt}/4 次重试：${lastError.message}`);
      await sleep(1000 * 2 ** (attempt - 1) + Math.random() * 400);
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

/** Thinking blocks are only valid inside the turn that produced them. */
export function stripThinking(content = []) {
  return content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
}
