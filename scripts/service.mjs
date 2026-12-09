#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_LABEL = 'com.jacklau.deputy-agent';
export const xmlEscape = (s) => String(s).replace(/[&<>"']/g,
  (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]);

export function sanitizeProxyEnv(env) {
  const extraEnv = {}, skipped = [];
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    if (!env[key]) continue;
    if (env[key].includes('@')) skipped.push(key);
    else extraEnv[key] = env[key];
  }
  return { extraEnv, skipped };
}

export function defaultServicePaths({ home = os.homedir(), repoDir = path.resolve(import.meta.dirname, '..'),
  nodePath = process.execPath, label = DEFAULT_LABEL } = {}) {
  const logDir = path.join(home, 'Library', 'Logs', 'deputy-agent');
  return { home, repoDir, nodePath, label, entryScript: path.join(repoDir, 'src', 'index.js'),
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${label}.plist`), logDir,
    outLog: path.join(logDir, 'out.log'), errLog: path.join(logDir, 'err.log') };
}

export function renderLaunchdPlist({ label = DEFAULT_LABEL, nodePath, entryScript, repoDir, pathEnv = '',
  home, outLog, errLog, extraEnv = {} }) {
  const str = (v) => `<string>${xmlEscape(v)}</string>`;
  const kv = (k, v) => `<key>${xmlEscape(k)}</key>${str(v)}`;
  const searchPath = [...new Set([path.dirname(nodePath), path.join(home, '.local/bin'), '/opt/homebrew/bin',
    '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', ...pathEnv.split(':').filter(Boolean)])].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  ${kv('Label', label)}
  <key>ProgramArguments</key><array>${str(nodePath)}${str(entryScript)}</array>
  ${kv('WorkingDirectory', repoDir)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>AbandonProcessGroup</key><true/>
  ${kv('ProcessType', 'Interactive')}
  ${kv('StandardOutPath', outLog)}
  ${kv('StandardErrorPath', errLog)}
  <key>EnvironmentVariables</key><dict>
    ${Object.entries({ ...extraEnv, PATH: searchPath, HOME: home }).map(([k, v]) => kv(k, v)).join('\n    ')}
  </dict>
</dict></plist>
`;
}

export function buildLaunchctlArgs(action, { uid, label = DEFAULT_LABEL, plistPath }) {
  const domain = `gui/${uid}`, target = `${domain}/${label}`;
  switch (action) {
    case 'bootstrap': return ['bootstrap', domain, plistPath];
    case 'bootout': case 'enable': case 'print': case 'kickstart': return [action, target];
    case 'restart': return ['kickstart', '-k', target];
    default: throw new Error(`未知 launchctl 操作：${action}`);
  }
}

export function manageService(action, { platform = process.platform, paths = defaultServicePaths(),
  uid = process.getuid?.(), env = process.env, run = spawnSync, print = console.log } = {}) {
  if (platform !== 'darwin') throw new Error('此服务管理器仅支持 macOS；Linux 请使用 systemctl --user');
  const exec = (bin, args, optional = false) => {
    const res = run(bin, args, { encoding: 'utf8' });
    if (res.error || (!optional && res.status !== 0)) throw new Error(`${bin} ${args[0]} 失败：${res.error?.message || res.stderr?.trim() || res.status}`);
    return res;
  };
  const ctl = (op, optional) => exec('launchctl', buildLaunchctlArgs(op, { ...paths, uid }), optional);
  switch (action) {
    case 'install': {
      fs.mkdirSync(path.dirname(paths.plistPath), { recursive: true });
      fs.mkdirSync(paths.logDir, { recursive: true });
      const { extraEnv, skipped } = sanitizeProxyEnv(env);
      if (skipped.length) print(`含凭证的代理未写入 plist：${skipped.join(', ')}。请放入 .env 或 deputy-agent.env。`);
      fs.writeFileSync(paths.plistPath, renderLaunchdPlist({ ...paths, pathEnv: env.PATH, extraEnv }), { mode: 0o644 });
      exec('plutil', ['-lint', paths.plistPath]);
      ctl('bootout', true);
      ctl('enable');
      ctl('bootstrap');
      print(`已安装并启动 ${paths.label}，用户登录后自动运行。日志：${paths.logDir}`);
      print('若仓库位于 ~/Documents，macOS 隐私权限可能限制后台进程访问，请检查日志中的 EPERM。');
      break;
    }
    case 'uninstall':
      ctl('bootout', true);
      fs.rmSync(paths.plistPath, { force: true });
      print('已卸载服务');
      break;
    case 'start': ctl(ctl('print', true).status === 0 ? 'kickstart' : 'bootstrap'); break;
    case 'stop': ctl('bootout'); break;
    case 'restart': ctl('restart'); break;
    case 'status': {
      // launchctl print also includes environment variables; show only service diagnostics.
      const { stdout } = ctl('print');
      print([paths.label, ...stdout.split('\n').filter((s) => /^\s*(state|pid|runs|last exit code|last terminating signal) = /.test(s))].join('\n'));
      break;
    }
    default: throw new Error('用法：node scripts/service.mjs install|uninstall|start|stop|restart|status');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { manageService(process.argv[2]); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
