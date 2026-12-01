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
