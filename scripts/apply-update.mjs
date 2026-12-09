#!/usr/bin/env node
/**
 * Detached updater for a self-edit.
 *
 * Runs *outside* the bot process, because the bot cannot report on its own
 * restart: it is the thing being restarted. Sequence:
 *
 *   restart → wait for the new process to mark itself healthy in sqlite
 *           → healthy: mark applied
 *           → timeout: git reset --hard <head_before>, restart, mark rolled_back
 *
 * The bot reads the resulting status on boot and tells the user.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { DEFAULT_LABEL, buildLaunchctlArgs } from './service.mjs';

const REPO = path.resolve(import.meta.dirname, '..');
const DB = path.join(REPO, 'state', 'deputy-agent.db');
const UNIT = 'deputy-agent';
const HEALTH_TIMEOUT_MS = Number(process.env.SELFEDIT_HEALTH_TIMEOUT_MS || 25_000);
const POLL_MS = 1000;

function note(msg) {
  process.stdout.write(`[update] ${msg}\n`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function restartService({ platform = process.platform, uid = process.getuid?.(),
  label = process.env.DEPUTY_LAUNCHD_LABEL || DEFAULT_LABEL, run = spawnSync } = {}) {
  const env = { ...process.env };
  if (platform !== 'darwin' && uid != null) env.XDG_RUNTIME_DIR ||= `/run/user/${uid}`;
  const [bin, args] = platform === 'darwin'
    ? ['launchctl', buildLaunchctlArgs('restart', { uid, label })]
    : ['systemctl', ['--user', 'restart', UNIT]];
  const res = run(bin, args, { encoding: 'utf8', env, timeout: 60_000 });
  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: res.error?.message || (res.stderr ?? '').trim() };
}

function git(args) {
  const res = spawnSync('git', args, { cwd: REPO, encoding: 'utf8', timeout: 60_000 });
  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() };
}

async function main() {
  const id = Number(process.argv[2]);
  if (!Number.isInteger(id) || id <= 0) throw new Error('用法: apply-update.mjs <selfedit-id>');
  if (!fs.existsSync(DB)) throw new Error(`找不到数据库 ${DB}`);

  const db = new DatabaseSync(DB);
  db.exec('PRAGMA busy_timeout = 5000;');

  const rec = db.prepare('SELECT * FROM selfedit WHERE id = ?').get(id);
  if (!rec) throw new Error(`没有 #${id} 记录`);
  if (!rec.head_before) throw new Error(`#${id} 缺少回滚点`);

  const maxBoot = () => Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM boots').get().m);
  const bootAfter = (bootId) =>
    db.prepare('SELECT * FROM boots WHERE id > ? AND healthy_at IS NOT NULL ORDER BY id LIMIT 1').get(bootId);

  const setStatus = (status) =>
    db.prepare('UPDATE selfedit SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);

  const startBoot = maxBoot();
  note(`#${id} 提交 ${rec.head_after ?? '?'}，开始重启（boot 基线 ${startBoot}）`);

  const first = restartService();
  if (!first.ok) note(`重启命令返回非 0：${first.err.slice(0, 200)}`);

  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    if (bootAfter(startBoot)) {
      setStatus('applied');
      note(`#${id} 新进程健康，更新生效`);
      return;
    }
  }

  note(`#${id} ${HEALTH_TIMEOUT_MS}ms 内未见健康启动，开始回滚到 ${rec.head_before}`);
  const reset = git(['reset', '--hard', rec.head_before]);
  if (!reset.ok) {
    setStatus('rolled_back');
    note(`回滚失败：${reset.err.slice(0, 200)}（需要人工介入）`);
    return;
  }

  const restoreBoot = maxBoot();
  restartService();

  const rollbackDeadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < rollbackDeadline) {
    await sleep(POLL_MS);
    if (bootAfter(restoreBoot)) {
      setStatus('rolled_back');
      note(`#${id} 已回滚并恢复运行`);
      return;
    }
  }

  setStatus('rolled_back');
  note(`#${id} 已回滚，但旧版本也没起来——需要人工检查`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
  .then(() => process.exit(0))
  .catch((err) => {
    note(`失败：${err?.message ?? err}`);
    process.exit(1);
  });
