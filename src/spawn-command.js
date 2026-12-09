/**
 * `/new` — spawn a herdr agent straight from chat, bypassing the model.
 *
 * Talking the LLM into calling `spawn_agent` costs a round trip (~5–20s and a
 * few thousand tokens) for something the user already stated explicitly. This
 * parser turns the command line into the tool input deterministically.
 *
 *   /new 把 docs 补上
 *   /new --cwd ~/VQC0901 跑一遍构建
 *   /new --split --name build-check 跑构建
 */
const FLAGS_WITH_VALUE = new Map([
  ['--cwd', 'cwd'],
  ['-c', 'cwd'],
  ['--agent', 'agent'],
  ['--model', 'model'],
  ['--name', 'name'],
  ['-n', 'name'],
]);
const BOOL_FLAGS = new Map([
  ['--split', 'split'],
  ['-s', 'split'],
]);

export function parseSpawnArgs(input) {
  const tokens = String(input ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const opts = { task: '', cwd: '', name: '', split: false };
  const words = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    const valueFlag = FLAGS_WITH_VALUE.get(token);
    if (valueFlag) {
      const value = tokens[i + 1];
      if (value === undefined) {
        return { error: `${token} 后面缺参数` };
      }
      opts[valueFlag] = value;
      i += 1;
      continue;
    }

    const boolFlag = BOOL_FLAGS.get(token);
    if (boolFlag) {
      opts[boolFlag] = true;
      continue;
    }

    if (token.startsWith('--') && token.length > 2) {
      return { error: `未知参数 ${token}` };
    }

    words.push(token);
  }

  opts.task = words.join(' ').trim();
  if (!opts.task) {
    return { error: '缺任务描述' };
  }
  return opts;
}

export const SPAWN_USAGE = [
  '用法：',
  '· /new <任务>                  在 herdr 或 macOS 终端窗口启动 agent',
  '· /new --agent <grok|claude|codex> --model <模型> <任务>',
  '· /new --cwd <目录> <任务>     指定工作目录',
  '· /new --split <任务>          在当前 pane 分屏，而不是新开 tab',
  '· /new --name <名字> <任务>    自定义 agent 名字',
].join('\n');
