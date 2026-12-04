function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function emit(level, args) {
  const line = `[${stamp()}] [${level}]`;
  const fn = level === 'ERROR' ? console.error : level === 'WARN' ? console.warn : console.log;
  fn(line, ...args);
}

export const log = {
  info: (...args) => emit('INFO ', args),
  warn: (...args) => emit('WARN ', args),
  error: (...args) => emit('ERROR', args),
  debug: (...args) => {
    if (process.env.AGENT_DEBUG === '1') emit('DEBUG', args);
  },
};

/** Truncate a string to `max` chars, keeping head and tail for readability. */
export function clip(text, max = 400) {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (!s || s.length <= max) return s;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  return `${s.slice(0, head)}\n…[省略 ${s.length - max} 字]…\n${s.slice(-tail)}`;
}

/**
 * 本模块对外导出（public API）：
 *
 * - `log`：全局日志对象，提供 `info` / `warn` / `error` / `debug` 四个方法。
 *   每条日志会自动加上 `[YYYY-MM-DD HH:mm:ss] [LEVEL]` 前缀，并分别走
 *   `console.log` / `console.warn` / `console.error` 输出；`debug` 仅在
 *   环境变量 `AGENT_DEBUG === '1'` 时才打印，其余情况静默。
 * - `clip(text, max = 400)`：辅助函数（非 log 对象成员），用于把过长的
 *   文本截断成「头部 70% + 省略提示 + 尾部 30%」，方便写日志时收敛体积。
 *
 * 用法：`import { log } from './log.js'; log.info('hello', { a: 1 });`
 * 注意：`log` 是无状态共享实例，不提供日志级别切换或文件落盘能力，逻辑保持
 * 现有实现不变，此处仅作说明。
 */
