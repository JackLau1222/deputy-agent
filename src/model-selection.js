import { config } from './config.js';
import { listGrokModels } from './cli-agents.js';

export async function modelCatalog(backend, listModels = listGrokModels) {
  if (config.models.choices.length) return config.models.choices;
  if (backend !== 'grok') return [];
  try { return await listModels(); } catch { return []; }
}

const tokens = text => text.normalize('NFKC').toLowerCase().match(/\p{L}+|\d+/gu) || [];
const numeric = word => /^\d+$/.test(word);

// Accept a single insertion, deletion, substitution or adjacent swap in
// a distinctive word. Never fuzzy-match a version or a short acronym.
function near(a, b) {
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  if (b.length > a.length) return b.slice(i + 1) === a.slice(i);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

/** Resolve locally against this backend's catalog; no model call or task text required. */
export async function resolveModel(backend, input, listModels) {
  const requested = String(input ?? '').trim();
  if (!requested) return { model: '' };
  const catalog = [...new Set(await modelCatalog(backend, listModels))];
  if (!catalog.length) {
    return backend === 'grok' ? { error: '暂时无法获取 Grok 模型列表，请稍后重试 /model。' } : { model: requested };
  }
  if (catalog.includes(requested)) return { model: requested };

  const latest = /最新(?:版本?)?|\b(?:latest|newest)\b/i;
  const query = tokens(requested.replace(latest, ' ')
    .replace(/双子座/g, ' gemini ').replace(/霓虹/g, ' neon ')
    .replace(/请?(?:使用|用|选择)|模型|的|\b(?:use|the|model)\b/gi, ' '));
  const words = query.filter(t => !numeric(t));
  const version = query.filter(numeric);
  const entries = catalog.map(model => ({ model, parts: tokens(model) }));
  let matches = entries.filter(e => e.parts.join('-') === query.join('-'));
  if (!matches.length && words.length) {
    const candidates = entries.filter(({ parts }) => {
      const numbers = parts.filter(numeric);
      return version.every((v, i) => numbers[i] === v);
    });
    matches = candidates.filter(({ parts }) => words.every(w => parts.includes(w)));
    if (!matches.length) {
      matches = candidates.filter(({ parts }) => {
        const missing = words.filter(w => !parts.includes(w));
        return missing.length === 1 && parts.some(p => !numeric(p) && near(missing[0], p));
      });
    }
  }
  if (matches.length > 1 && latest.test(requested)) {
    // Only compare versions of the same family, never e.g. Sol vs Astra.
    const families = new Set(matches.map(e => e.parts.filter(t => !numeric(t)).join('-')));
    if (families.size === 1) {
      const number = e => e.parts.filter(numeric).join('.');
      const compare = (a, b) => number(b).localeCompare(number(a), 'en', { numeric: true });
      matches.sort(compare);
      if (compare(matches[0], matches[1]) !== 0) return { model: matches[0].model };
    }
  }
  if (matches.length === 1) return { model: matches[0].model };
  const ambiguous = matches.length > 1;
  const overlap = e => words.filter(w => e.parts.includes(w)).length;
  const related = entries.filter(overlap).sort((a, b) => overlap(b) - overlap(a));
  const suggestions = ambiguous ? matches : related.length ? related : entries;
  const names = suggestions.slice(0, 8).map(e => e.model).join('、');
  return { error: `${ambiguous ? '匹配到多个模型' : '不支持该模型'}「${requested}」。可选：${names}。请指定更完整的名称。` };
}
