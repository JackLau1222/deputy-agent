import fs from 'node:fs';
import path from 'node:path';

const name = /^[a-z][a-z0-9_-]{0,31}$/;
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const units = { s: 1000, m: 60000, h: 3600000, d: 86400000 };

function check(ok, field) {
  if (!ok) throw new Error('无效或重复的字段：' + field);
}

function integer(value, fallback, min = 1) {
  if (value === undefined) return fallback;
  check(Number.isSafeInteger(value) && value >= min, '整数');
  return value;
}

function schedule(s, jobs) {
  check(typeof s.job === 'string' && name.test(s.job) && !jobs.has(s.job), 'job');
  jobs.add(s.job);
  check(('every' in s) !== ('at' in s), 'every/at');
  const timeoutMs = Math.min(600000, Math.max(5000, integer(s.timeoutMs, 60000)));
  if ('at' in s) {
    check(Array.isArray(s.at) && s.at.length && s.at.every(x => typeof x === 'string' && clock.test(x)), 'at');
    return { job: s.job, at: s.at, timeoutMs };
  }
  const match = typeof s.every === 'string' && /^([1-9]\d*)([smhd])$/.exec(s.every);
  const everyMs = match && Number(match[1]) * units[match[2]];
  check(Number.isSafeInteger(everyMs) && everyMs >= 15000, 'every');
  return { job: s.job, everyMs, timeoutMs };
}

export function loadModuleRegistry({ configPath, reservedCommands = () => new Set(), defaultDataRoot, execPath = process.execPath }) {
  const modules = [], errors = [];
  let entries;
  try {
    const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    entries = Array.isArray(data) ? data : data.modules;
    check(Array.isArray(entries), 'modules');
  } catch (err) {
    if (err.code !== 'ENOENT') errors.push('模块配置读取失败：' + err.message);
    return { modules, errors };
  }
  const used = new Set(['/mod', '/modules', ...reservedCommands()]);
  for (const m of entries) {
    try {
      const { id, enabled = true, cwd, configPath = '', dataDir = '', command, ai = {}, output = {} } = m;
      check(typeof id === 'string' && name.test(id) && !modules.some(x => x.id === id), 'id');
      check(typeof enabled === 'boolean', 'enabled');
      check(Array.isArray(command) && command.length && command.every(x => typeof x === 'string' && x.trim()), 'command');
      if (command[0] === 'node') command[0] = execPath;
      check(typeof cwd === 'string' && path.isAbsolute(cwd), 'cwd');
      for (const p of [configPath, dataDir]) check(typeof p === 'string' && (!p || path.isAbsolute(p)), '路径');
      const commands = (m.commands === undefined ? [] : m.commands).map(x => x.toLowerCase());
      check(new Set(commands).size === commands.length && commands.every(x => x.startsWith('/') && name.test(x.slice(1)) && !used.has(x)), 'commands');
      const jobs = new Set();
      const schedules = (m.schedules === undefined ? [] : m.schedules).map(s => schedule(s, jobs));
      for (const obj of [ai, output]) check(obj && typeof obj === 'object' && !Array.isArray(obj), 'ai/output');
      const { backend = '', model = '' } = ai;
      const { mode = 'dry-run', chatId = '', quietHours = '' } = output;
      check([backend, model, chatId, quietHours].every(x => typeof x === 'string'), '字符串');
      check(['dry-run', 'live', 'muted'].includes(mode), 'mode');
      check(!quietHours || (quietHours.split('-').length === 2 && quietHours.split('-').every(x => clock.test(x))), 'quietHours');
      modules.push({ id, enabled, command, cwd, configPath, dataDir: dataDir || path.join(defaultDataRoot, id), commands, schedules,
        ai: { enabled: Boolean(ai.enabled), backend, model, maxCallsPerRun: integer(ai.maxCallsPerRun, 10) },
        output: { mode, chatId, quietHours, maxPerHour: integer(output.maxPerHour, 6, 0), dedupeTtlDays: integer(output.dedupeTtlDays, 14) } });
      commands.forEach(x => used.add(x));
    } catch (err) { errors.push((typeof m?.id === 'string' ? m.id : '未知模块') + '：' + err.message); }
  }
  return { modules, errors };
}
